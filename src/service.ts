import fs from "fs";
import path from "path";
import { startHealthServer } from "./health/HealthServer";
import { TelegramBotService } from "./telegram/TelegramBotService";
import { config, enabledAdapterNames, ideDisplayName } from "./config";
import { logger } from "./logger";
import { DiscordService } from "./platform/DiscordService";
import { EmailService } from "./platform/EmailService";
import { notificationHub } from "./platform/NotificationHub";
import { autoIde } from "./cdp/AutoIde";
import { localLabel, preferredLocal, startImLocal } from "./platform/localIm";
import { startMobile } from "./mobile/start";
import { runStartupPreflightCheck } from "./cdp/CdpPreflightCheck";

function consumeRestartFlag(): boolean {
  const flag = path.resolve(process.cwd(), "tmp", "courier-restart.flag");
  try {
    if (!fs.existsSync(flag)) {
      return false;
    }
    fs.unlinkSync(flag);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const restarted = consumeRestartFlag();
  const [conflicts, local] = await Promise.all([autoIde.start(), startImLocal()]);
  const target = autoIde.current;
  const bot = new TelegramBotService();
  const discord = new DiscordService();
  const email = new EmailService();
  bot.start();
  discord.start();
  email.start();
  const mobileBusyReason = startMobile();
  startHealthServer(mobileBusyReason);
  const native = preferredLocal(local ?? [], target);
  const ideName = native ? localLabel(native) : target ? ideDisplayName(target) : "未连接 IDE";
  logger.info(
    `${ideName} multi-platform bridge started (auto=${native?.ide ?? target ?? "none"}, preferred=${config.bridgeIdeTarget}, port=${config.port}, adapters=${enabledAdapterNames().join(",")}; /targets lists every IDE window)`
  );

  const startupNotice = `Courier 已${restarted ? "重启" : "启动"}（${ideName}，端口 ${config.port}，适配器 ${enabledAdapterNames().join(",") || "无"}）。`;
  if (process.env.COURIER_QUIET_START !== "1") {
    notificationHub.notifyAll([startupNotice, ...conflicts].join("\n")).catch((error) => {
      logger.warn({ error }, "Failed to send startup notify");
    });
  }

  if (target && config.bridgeBackendMode === "cdp") {
    // Confirmed port conflicts are already in the startup notice. Keep DOM diagnostics in the log.
    void runStartupPreflightCheck(undefined, target);
  }
}

main().catch((error) => {
  logger.error({ error }, "Fatal startup error");
  process.exit(1);
});
