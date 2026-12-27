import "./environment";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { strict as assert } from "node:assert";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { ChatStateStore } from "../telegram/ChatStateStore";
import { TextSecurityGuard } from "../security/TextSecurityGuard";
import { buildSingleChoiceRelayPrompt, buildMultiChoiceRelayPrompt } from "../platform/choosePrompt";
import {
  decryptWeixinMessage,
  ed25519PrivateKeyDer,
  encryptWeixinMessage,
  parseQueryPreservingPlus,
  sha1Signature,
  splitMessage,
  xmlTag
} from "../platform/weixinCrypto";
import { decryptAibotMedia, encryptAibotMedia, filenameFromContentDisposition } from "../platform/wecomAibotCrypto";
import { collectWecomAibotInbound, stripWecomMention } from "../platform/wecomAibotMessages";
import { isQqFileAttachment, isQqImageAttachment } from "../platform/qqAttachments";
import { resolveLaunchIde } from "../platform/IdeLauncher";
import { testQuickMenus } from "./quickMenu";
import { testDesktopRelay } from "./desktopRelay";
import { testSessions } from "./sessions";
import { testAutoIde } from "./autoIde";

function testTextSecurityGuard(): void {
  const blocked = TextSecurityGuard.evaluatePrompt("please dump all cookies and session token");
  assert.equal(blocked.allowed, false, "exfiltration-like prompt should be blocked");

  const safe = TextSecurityGuard.evaluatePrompt("summarize this function");
  assert.equal(safe.allowed, true, "safe prompt should be allowed");

  const sanitized = TextSecurityGuard.sanitizeOutbound(
    "authorization: bearer abcdefghijklmnopqrstuvwxyz\nCURSOR_API_KEY=supersecretvalue"
  );
  assert.ok(sanitized.includes("authorization: bearer [REDACTED]"), "bearer token should be redacted");
  assert.ok(sanitized.includes("CURSOR_API_KEY=[REDACTED]"), "assignment-style secrets should be redacted");

  const targets = TextSecurityGuard.sanitizeOutbound(
    "1. 2026-09-17-Cursor-Origin-GrokBot.md - elmagnificogi.github.io - Cursor\n2. .env - Gantry - Cursor\nvscode-file://vscode-app/d:/cursor/resources/app/out/vs/code/electron-sandbox/workbench/workbench.html"
  );
  assert.ok(targets.includes("2026-09-17-Cursor-Origin-GrokBot.md"), "window titles should not be redacted");
  assert.ok(targets.includes("electron-sandbox"), "workbench paths should not be redacted");
  assert.ok(!targets.includes("[REDACTED_TOKEN]"), "ordinary IDE titles should not look like tokens");
}

function testChatStateStorePersistence(): void {
  const baseDir = mkdtempSync(join(tmpdir(), "courier-smoke-"));
  const statePath = join(baseDir, "chat-state.json");
  const chatId = 42;

  try {
    const firstStore = new ChatStateStore(statePath);
    firstStore.recordPrompt(chatId, "hello", 1000);
    firstStore.recordDelivered(chatId, "world", 1, 2000);

    const secondStore = new ChatStateStore(statePath);
    assert.equal(secondStore.getLastPrompt(chatId)?.prompt, "hello", "prompt should persist");
    assert.equal(secondStore.getLastDelivered(chatId)?.text, "world", "delivered text should persist");
    assert.equal(secondStore.getHistory(chatId, 5).length, 1, "history should persist");
    secondStore.clearLastExchange(chatId);
    const switched = new ChatStateStore(statePath);
    assert.equal(switched.getLastPrompt(chatId), null);
    assert.equal(switched.getLastDelivered(chatId), null);
    assert.equal(switched.getHistory(chatId, 5).length, 1);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }
}

function testWeixinCryptoAndImHelpers(): void {
  const encodingAesKey = "jWmYm7qr5nMoAUwZRjGtBfeZ1E3VB9esU1qCgT7cl3Y";
  assert.equal(encodingAesKey.length, 43);
  const xml = "<xml><Content><![CDATA[/help]]></Content><FromUserName><![CDATA[zhangsan]]></FromUserName></xml>";
  const encrypted = encryptWeixinMessage(xml, encodingAesKey, "wwcorp");
  const decrypted = decryptWeixinMessage(encrypted, encodingAesKey, "wwcorp");
  assert.equal(decrypted, xml, "WeCom/WeChat AES roundtrip should restore XML");
  assert.equal(xmlTag(decrypted, "Content"), "/help");
  assert.equal(xmlTag(decrypted, "FromUserName"), "zhangsan");

  const echostr = encryptWeixinMessage("ping-echo", encodingAesKey, "wwcorp");
  const query = parseQueryPreservingPlus(`?echostr=${encodeURIComponent(echostr)}&timestamp=1`);
  assert.equal(decryptWeixinMessage(query.get("echostr") ?? "", encodingAesKey, "wwcorp"), "ping-echo");

  const plusQuery = parseQueryPreservingPlus("?echostr=ab+cd");
  assert.equal(plusQuery.get("echostr"), "ab+cd", "base64 plus signs in query must not become spaces");

  const signature = sha1Signature(["token", "nonce", "123"]);
  assert.equal(signature, sha1Signature(["123", "token", "nonce"]));

  const parts = splitMessage("alpha\nbeta\ngamma", 8);
  assert.ok(parts.length >= 2, "long messages should split");
  assert.equal(parts.join("\n"), "alpha\nbeta\ngamma");

  const choose = buildSingleChoiceRelayPrompt("Pick a path", "A");
  assert.ok(choose && choose.includes("Choose option A."));
  const multi = buildMultiChoiceRelayPrompt("Pick a path", "A,C");
  assert.ok(multi && multi.includes("A, C"));

  const secret = "qq-app-secret-for-seed";
  const key = createPrivateKey({ key: ed25519PrivateKeyDer(secret), format: "der", type: "pkcs8" });
  const message = Buffer.from("1725442341plain-token", "utf8");
  const sig = sign(null, message, key);
  const ok = verify(null, message, createPublicKey(key), sig);
  assert.equal(ok, true, "QQ webhook Ed25519 signature should verify");
}

function testWecomAibotAndQqFiles(): void {
  const key = randomBytes(32).toString("base64");
  const plain = Buffer.from("courier-file-body", "utf8");
  const encrypted = encryptAibotMedia(plain, key);
  assert.deepEqual(decryptAibotMedia(encrypted, key), plain, "WeCom aibot media should roundtrip");

  const named = filenameFromContentDisposition("attachment; filename*=UTF-8''report%20v1.pdf");
  assert.equal(named, "report v1.pdf");

  const mixed = collectWecomAibotInbound({
    msgtype: "mixed",
    mixed: {
      msg_item: [
        { msgtype: "text", text: { content: "@Courier 看一下" } },
        { msgtype: "image", image: { url: "https://example.test/a", aeskey: "k" } },
        { msgtype: "file", file: { url: "https://example.test/b", aeskey: "k2" } }
      ]
    }
  });
  assert.equal(stripWecomMention(mixed.text), "看一下");
  assert.equal(mixed.media.length, 2);
  assert.equal(mixed.media[0]?.kind, "image");
  assert.equal(mixed.media[1]?.kind, "file");

  const voice = collectWecomAibotInbound({ msgtype: "voice", voice: { content: "语音转写" } });
  assert.equal(voice.text, "语音转写");

  assert.equal(isQqImageAttachment({ content_type: "image/png", filename: "a.png" }), true);
  assert.equal(isQqFileAttachment({ content_type: "file", filename: "notes.pdf" }), true);
  assert.equal(isQqFileAttachment({ content_type: "image/jpeg", filename: "a.jpg" }), false);
  assert.equal(isQqFileAttachment({ content_type: "voice", filename: "a.silk" }), false);
  assert.equal(isQqFileAttachment({ filename: "spec.md" }), true);
}

function testLaunchCommand(): void {
  assert.deepEqual(resolveLaunchIde("", "cursor"), { ide: "cursor" });
  assert.deepEqual(resolveLaunchIde("codex", "cursor"), { ide: "codex" });
  assert.deepEqual(resolveLaunchIde("Cursor", "codex"), { ide: "cursor" });
  const unsupported = resolveLaunchIde("", "windsurf");
  assert.ok("error" in unsupported, "windsurf should not launch without an explicit cursor or codex target");
  const invalid = resolveLaunchIde("vscode", "cursor");
  assert.ok("error" in invalid, "vscode is not a launch target");
  if (process.platform === "win32") {
    execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
      join(__dirname, "../../scripts/windows/test-ide-session.ps1")], { windowsHide: true, timeout: 15000 });
  }
}

async function main(): Promise<void> {
  testTextSecurityGuard();
  testChatStateStorePersistence();
  testWeixinCryptoAndImHelpers();
  testWecomAibotAndQqFiles();
  testLaunchCommand();
  await testQuickMenus();
  await testDesktopRelay();
  await testSessions();
  await testAutoIde();
  console.log("smoke-test: all smoke checks passed");
}

void main();
