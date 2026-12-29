// Keep the Windows supervisor independent of IDE, mobile and adapter imports.
if (process.platform === "win32" && !(process.env.COURIER_WATCH_WORKER === "1" && process.send)) {
  require("../scripts/windows/courier-watch.cjs").watch(__filename.endsWith(".js"))
    .catch((error: unknown) => { console.error(error); process.exitCode = 1; });
} else {
  if (process.env.COURIER_WATCH_WORKER === "1" && process.send) {
    delete process.env.COURIER_WATCH_WORKER;
    // An aborted upgrade must not leave a worker holding the port during rollback.
    process.once("disconnect", () => process.exit(1));
  }
  require("./service");
}
