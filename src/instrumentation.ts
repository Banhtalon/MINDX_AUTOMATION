export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (
      process.env.MINDX_DISABLE_SCHEDULER === "1" ||
      process.env.NODE_ENV === "test"
    ) {
      return;
    }

    try {
      const { startAdminAutoSyncScheduler } = await import(
        "./lib/admin-center/admin-auto-sync-scheduler"
      );
      startAdminAutoSyncScheduler();
    } catch (err) {
      console.error("[instrumentation] Failed to start Admin Auto-Sync Scheduler:", err);
    }
  }
}
