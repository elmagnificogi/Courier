import { QuestionDelivery } from "./codexQuestions";
import { CursorUIA } from "./cursorUIA";
import { CodexRpc, findCodex, LocalCodex } from "./localCodex";
import { NativeCursor } from "./nativeCursor";
import type { WindowInfo } from "./desktop";
import type { MobileStore, Task } from "./store";

// The accessibility provider must serialize *all* UI actions in the interactive
// Windows session. Selection, transcripts and Codex RPC callbacks belong to the
// individual client, never to the shared window scanner.
const delivery = new QuestionDelivery();
let worker: CursorUIA | undefined;
let clients = 0;
export function openLocalAccess() {
  const cursor = process.platform === "win32" && process.arch === "x64" && process.env.COURIER_CURSOR_UIA !== "0"
    ? worker ??= new CursorUIA() : undefined;
  clients++;
  let closed = false;
  return {
    cursor,
    codex(store?: MobileStore) {
      const exe = findCodex();
      return exe ? new LocalCodex(new CodexRpc(exe), store, delivery) : undefined;
    },
    window(info: WindowInfo, lastTask?: () => Task | undefined) {
      if (!cursor) throw new Error("当前环境无法连接本机 Cursor。");
      return new NativeCursor(info, cursor.forWindow(info.target), undefined, lastTask);
    },
    close() {
      if (closed) return;
      closed = true;
      if (--clients === 0) {
        worker?.close();
        worker = undefined;
      }
    }
  };
}
