import { strict as assert } from "node:assert";
import { autoIde } from "../cdp/AutoIde";
import { config, IDE_TARGETS, ideDebugUrl, IdeTarget } from "../config";
import { CommandRouter } from "../platform/CommandRouter";

export async function testAutoIde(): Promise<void> {
  const original = { ...config };
  const fetch = globalThis.fetch;
  const channel = "qq:auto";
  const router = new CommandRouter();
  const bridge = router["bridge"];
  const sent: IdeTarget[] = [];
  router["stateStore"].recordPrompt = () => {};
  router["stateStore"].recordDelivered = () => {};
  bridge.relayPrompt = async (_prompt, _options, ide) => { sent.push(ide!); return "ok"; };
  const online = new Set<IdeTarget>();
  let agent = "";
  let codexUrl = "app://localhost/index.html";
  let requests = 0;
  try {
    Object.assign(config, {
      bridgeBackendMode: "cdp", bridgeIdeTarget: "cursor",
      cursorRemoteDebugUrl: "http://localhost:9901", codexRemoteDebugUrl: "http://localhost:9902",
      windsurfRemoteDebugUrl: "http://localhost:9903", vscodeRemoteDebugUrl: "http://localhost:9904"
    });
    globalThis.fetch = async input => {
      requests++;
      const ide = IDE_TARGETS.find(key => String(input).startsWith(ideDebugUrl(key) + "/"));
      if (!ide || !online.has(ide)) throw new Error("port closed");
      if (String(input).endsWith("/json/version")) {
        return Response.json({ "User-Agent": ide === "cursor" ? agent : "Chrome/123" });
      }
      const url = ide === "codex" ? codexUrl : "vscode-file://vscode-app/window/workbench.html";
      return Response.json([{ id: "main", type: "page", url, webSocketDebuggerUrl: "ws://localhost/main" }]);
    };
    for (const ide of IDE_TARGETS) {
      const client = bridge["clients"][ide];
      client.listChatTargets = async () => online.has(ide) ? [{ id: ide, type: "page", title: "Demo", url: "" }] : [];
      client.targetSelectionStatus = async () => ({ mode: "auto", manualTargetId: null, manualTargetTitle: null });
      client.selectTarget = async () => ({ text: "ok", metadata: { target_id: ide } });
    }

    assert.deepEqual(await autoIde.start(), []);
    assert.match((await router.mainMenu(channel)).title, /未连接/);
    assert.match(await router.handle(channel, "/target"), /暂无可连接/);
    assert.match(await router.handle(channel, "test"), /暂无可连接/);
    assert.equal(sent.length, 0);
    assert.match(await router.handleImText(channel, "启动或重开"), /启动 Codex/);

    online.add("codex");
    codexUrl = "app://localhost/detached-window.html";
    assert.equal(await router.refreshIde(channel), null);
    codexUrl = "app://localhost/index.html";
    assert.match(await router.handleImText(channel, "菜单"), /Courier · Codex/);
    assert.match(await router.handleImText(channel, "当前窗口"), /Codex/);
    assert.match(await router.handleImText(channel, "切换已有窗口"), /Codex（当前）/);
    assert.equal(await router.handleImText(channel, "test"), "ok");
    assert.deepEqual(sent, ["codex"]);
    await autoIde.start();
    assert.equal(router.ideLabel("wecom:other"), "Codex");
    online.add("cursor");
    autoIde["checkedAt"] = 0;
    assert.equal(await router.refreshIde(channel), "codex", "a late starter must not steal the route");
    assert.match(await router.handleImText(channel, "窗口1"), /Cursor/);
    assert.equal(router.ideLabel(channel), "Cursor");
    assert.equal(router.ideLabel("wecom:other"), "Codex");
    assert.match(await router.handleImText(channel, "自动选择"), /Codex/);
    assert.equal(router.ideLabel(channel), "Codex");

    await autoIde.start();
    assert.equal(router.ideLabel(channel), "Cursor", "prefer the configured IDE when both are ready at startup");
    online.delete("cursor");
    autoIde["checkedAt"] = 0;
    assert.equal(await router.refreshIde(channel), "codex");
    online.add("cursor");
    agent = "Windsurf/1.0";
    assert.match((await autoIde.start()).join(""), /Cursor.*Windsurf/);
    assert.equal(router.ideLabel(channel), "Codex");
    for (const ide of ["windsurf", "vscode"] as const) {
      online.clear();
      online.add(ide);
      await autoIde.start();
      assert.equal(autoIde.current, ide);
    }

    config.bridgeBackendMode = "api";
    requests = 0;
    await autoIde.start();
    assert.equal(await router.refreshIde(channel), "cursor");
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = fetch;
    Object.assign(config, original);
    autoIde["active"] = false;
  }
}
