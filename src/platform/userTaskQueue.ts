import { logger } from "../logger";

// Reserve the user's place synchronously. A delayed/rejected acknowledgement
// must never release a later job while its predecessor is still executing.
export async function enqueueUserTask(
  tails: Map<string, Promise<void>>, depths: Map<string, number>, user: string,
  job: () => Promise<void>, notify?: (ahead: number) => Promise<void>
): Promise<void> {
  const ahead = depths.get(user) ?? 0;
  depths.set(user, ahead + 1);
  const previous = tails.get(user) ?? Promise.resolve();
  const notice = ahead && notify ? Promise.resolve().then(() => notifyAhead(notify, ahead)) : undefined;
  const run = Promise.all([previous.catch(() => undefined), notice]).then(job);
  tails.set(user, run);
  try {
    await run;
  } finally {
    if (tails.get(user) === run) tails.delete(user);
    const remaining = (depths.get(user) ?? 1) - 1;
    if (remaining > 0) depths.set(user, remaining);
    else depths.delete(user);
  }
}

async function notifyAhead(notify: (ahead: number) => Promise<void>, ahead: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("queue notice timeout")), 10000);
    });
    await Promise.race([notify(ahead), deadline]);
  } catch {
    logger.warn("排队提醒发送失败或超时，将继续按顺序处理任务。");
  } finally {
    clearTimeout(timer);
  }
}
