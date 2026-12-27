import { randomBytes } from "node:crypto";
import { QuickButton, QuickMenu } from "./quickMenu";

interface PendingCard {
  channelId: string;
  expires: number;
  actions: Map<string, QuickButton>;
}

/** Bind each card to its requester and only accept buttons we actually sent. */
export class WeComMenuCards {
  private readonly cards = new Map<string, PendingCard>();

  create(channelId: string, menu: QuickMenu, taskId = randomBytes(12).toString("hex")) {
    const now = Date.now();
    for (const [id, card] of this.cards) {
      if (card.expires <= now || this.cards.size >= 500) this.cards.delete(id);
    }
    const actions = new Map<string, QuickButton>();
    const buttons = menu.buttons.map((button) => {
      const key = "courier_" + randomBytes(8).toString("hex");
      actions.set(key, button);
      return { text: button.label, key, style: /^(取消等待|确认重开)/.test(button.label) ? 2 : 1 };
    });
    this.cards.set(taskId, { channelId, expires: now + 30 * 60_000, actions });
    return {
      card_type: "button_interaction",
      main_title: { title: menu.title, desc: menu.description },
      button_list: buttons,
      task_id: taskId
    };
  }

  take(channelId: string, taskId: string, key: string): QuickButton | undefined {
    const card = this.cards.get(taskId);
    if (!card || card.channelId !== channelId || card.expires <= Date.now()) return;
    const action = card.actions.get(key);
    if (action) this.cards.delete(taskId);
    return action;
  }
}
