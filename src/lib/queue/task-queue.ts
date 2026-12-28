import EventEmitter from "node:events";
import { jobLogRepo, type JobLogRecord } from "../db/sqlite";

export type TaskJobType =
  | "AUTH_CHECK"
  | "AUTH_LOGIN"
  | "SYNC_CLASS"
  | "SAVE_COMMENTS"
  | "SCRAPE_SCORES"
  | "GRADE_HOMEWORK"
  | "UPLOAD_SPCK"
  | "CLEAR_SPCK"
  | "SPCK_DEMO_SHEET"
  | "GOOGLE_FORM_SUBMIT"
  | "CUSTOM";

export interface TaskDefinition<T = unknown> {
  id: string;
  jobType: TaskJobType;
  description: string;
  classId?: string;
  sessionId?: string;
  studentId?: string;
  submissionId?: string;
  execute: () => Promise<T>;
}

interface InternalQueuedTask extends TaskDefinition {
  reject: (err: Error) => void;
  historyItem: QueuedTaskItem;
}

export interface QueuedTaskItem {
  id: string;
  jobType: TaskJobType;
  description: string;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  classId?: string;
  sessionId?: string;
  studentId?: string;
  submissionId?: string;
  createdAt: string;
}

export interface QueueStatus {
  isRunning: boolean;
  isStopped: boolean;
  stopEpoch: number;
  currentTask: QueuedTaskItem | null;
  pendingCount: number;
  completedCount: number;
  failedCount: number;
  tasks: QueuedTaskItem[];
}

const globalForTaskQueue = globalThis as unknown as {
  __mindxSequentialTaskQueue?: SequentialTaskQueue;
};

export class SequentialTaskQueue {
  private static readonly MAX_TASK_HISTORY = 200;
  private static instance: SequentialTaskQueue | null = null;
  private queue: InternalQueuedTask[] = [];
  private taskHistory: QueuedTaskItem[] = [];
  private isProcessing = false;
  private isStopped = false;
  private stopEpoch = 0;
  private currentRunningTask: QueuedTaskItem | null = null;
  private emitter = new EventEmitter();

  private completedCount = 0;
  private failedCount = 0;

  private constructor() {
    this.emitter.setMaxListeners(50);
  }

  public static getInstance(): SequentialTaskQueue {
    if (globalForTaskQueue.__mindxSequentialTaskQueue) {
      SequentialTaskQueue.instance = globalForTaskQueue.__mindxSequentialTaskQueue;
      return globalForTaskQueue.__mindxSequentialTaskQueue;
    }
    if (!SequentialTaskQueue.instance) {
      SequentialTaskQueue.instance = new SequentialTaskQueue();
    }
    globalForTaskQueue.__mindxSequentialTaskQueue = SequentialTaskQueue.instance;
    return SequentialTaskQueue.instance;
  }

  /**
   * Enqueues a single-threaded task and returns a Promise resolving to its result.
   */
  public enqueue<T>(task: TaskDefinition<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.isStopped) {
        reject(
          new Error(
            "QUEUE_STOPPED: Hàng đợi đang ở trạng thái Dừng khẩn cấp. Vui lòng nhấn 'Tiếp tục chạy' trước khi thêm tác vụ mới."
          )
        );
        return;
      }

      const historyItem: QueuedTaskItem = {
        id: task.id,
        jobType: task.jobType,
        description: task.description,
        status: "PENDING",
        classId: task.classId,
        sessionId: task.sessionId,
        studentId: task.studentId,
        submissionId: task.submissionId,
        createdAt: new Date().toISOString(),
      };
      this.taskHistory.push(historyItem);
      this.trimTaskHistory();

      this.log({
        jobId: task.id,
        jobType: task.jobType,
        classId: task.classId,
        sessionId: task.sessionId,
        studentId: task.studentId,
        submissionId: task.submissionId,
        level: "INFO",
        message: `Đã xếp hàng tác vụ: ${task.description}`,
      });

      const wrappedTask: InternalQueuedTask = {
        ...task,
        reject,
        historyItem,
        execute: async () => {
          try {
            historyItem.status = "RUNNING";
            this.currentRunningTask = historyItem;
            this.emitStatus();

            const result = await task.execute();

            historyItem.status = "COMPLETED";
            this.completedCount++;
            resolve(result);
            return result;
          } catch (error) {
            historyItem.status = "FAILED";
            this.failedCount++;
            reject(error);
            throw error;
          } finally {
            this.currentRunningTask = null;
            this.emitStatus();
          }
        },
      };

      this.queue.push(wrappedTask);
      this.emitStatus();
      this.processNext();
    });
  }

  /**
   * Sequential execution loop. Guarantees that at any given moment,
   * exactly 1 task operates on the browser.
   */
  private async processNext(): Promise<void> {
    if (this.isProcessing || this.isStopped) {
      return;
    }

    if (this.queue.length === 0) {
      return;
    }

    this.isProcessing = true;
    const nextTask = this.queue.shift();

    if (nextTask) {
      try {
        await nextTask.execute();
      } catch (err) {
        this.log({
          jobId: nextTask.id,
          jobType: nextTask.jobType,
          classId: nextTask.classId,
          sessionId: nextTask.sessionId,
          studentId: nextTask.studentId,
          submissionId: nextTask.submissionId,
          level: "ERROR",
          message: `Lỗi thực thi tác vụ: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    this.isProcessing = false;

    // Continue to next task in queue unless stopped
    if (!this.isStopped && this.queue.length > 0) {
      this.processNext();
    } else {
      this.emitStatus();
    }
  }

  /**
   * Emergency stop: halts processing immediately, drains pending queue,
   * and rejects all pending promises without leaving hanging promises.
   */
  public stopQueue(): void {
    this.isStopped = true;
    this.stopEpoch += 1;
    (process as any).__mindxQueueStopped = true;
    (process as any).__mindxQueueStopEpoch = this.stopEpoch;
    const cancelError = new Error(
      "TASK_CANCELLED: Hàng đợi đã bị tạm dừng bởi giáo viên (Stop Bot)."
    );

    const pendingTasks = [...this.queue];
    this.queue = [];

    for (const item of pendingTasks) {
      if (item.historyItem.status === "PENDING") {
        item.historyItem.status = "CANCELLED";
      }
      try {
        item.reject(cancelError);
      } catch {
        // Ignore already rejected
      }
    }

    this.log({
      jobId: "SYSTEM",
      jobType: "CUSTOM",
      level: "WARN",
      message: `🚨 Đã kích hoạt lệnh DỪNG KHẨN CẤP (Stop Bot). Đã hủy ${pendingTasks.length} tác vụ đang chờ.`,
    });

    this.emitStatus();
  }

  /**
   * Resumes queue execution if previously stopped.
   */
  public resumeQueue(): void {
    (process as any).__mindxQueueStopped = false;
    if (this.isStopped) {
      this.isStopped = false;
      this.log({
        jobId: "SYSTEM",
        jobType: "CUSTOM",
        level: "INFO",
        message: "Hàng đợi đã được mở khóa tiếp tục chạy.",
      });
      this.emitStatus();
      this.processNext();
    }
  }

  /**
   * Clears all pending tasks in the queue and rejects their promises.
   */
  public clearQueue(): void {
    const cancelError = new Error("TASK_CANCELLED: Hàng đợi đã bị xóa bởi người dùng.");
    const pendingTasks = [...this.queue];
    this.queue = [];

    for (const item of pendingTasks) {
      if (item.historyItem.status === "PENDING") {
        item.historyItem.status = "CANCELLED";
      }
      try {
        item.reject(cancelError);
      } catch {
        // Ignore
      }
    }
    this.emitStatus();
  }

  /**
   * Emits and persists logs into SQLite and SSE listeners.
   */
  public log(entry: Omit<JobLogRecord, "id" | "timestamp">): void {
    try {
      jobLogRepo.add(entry);
    } catch (err) {
      console.error("[SequentialTaskQueue] Failed to save log to SQLite:", err);
    }

    const logRecord: JobLogRecord = {
      ...entry,
      timestamp: new Date().toISOString(),
    };
    this.emitter.emit("log", logRecord);
  }

  /**
   * Subscribes to realtime logs (e.g. for Server-Sent Events).
   */
  public subscribeLogs(listener: (log: JobLogRecord) => void): () => void {
    this.emitter.on("log", listener);
    return () => this.emitter.off("log", listener);
  }

  /**
   * Subscribes to queue state changes.
   */
  public subscribeStatus(listener: (status: QueueStatus) => void): () => void {
    this.emitter.on("status", listener);
    return () => this.emitter.off("status", listener);
  }

  private trimTaskHistory(): void {
    const cap = SequentialTaskQueue.MAX_TASK_HISTORY;
    if (this.taskHistory.length <= cap) return;
    let excess = this.taskHistory.length - cap;
    const trimmed: QueuedTaskItem[] = [];
    for (const item of this.taskHistory) {
      if (excess > 0 && item.status !== "PENDING" && item.status !== "RUNNING") {
        excess -= 1;
        continue;
      }
      trimmed.push(item);
    }
    this.taskHistory = trimmed;
  }

  private emitStatus(): void {
    this.emitter.emit("status", this.getStatus());
  }

  public getStopEpoch(): number {
    return this.stopEpoch;
  }

  /**
   * Returns shallow copies of the currently running task (if any) and every
   * task currently pending in the FIFO queue (not truncated by `getStatus().tasks.slice(-50)`).
   */
  public getActiveAndQueuedTasks(): QueuedTaskItem[] {
    const active: QueuedTaskItem[] = [];
    if (this.currentRunningTask) {
      active.push({ ...this.currentRunningTask });
    }
    for (const item of this.queue) {
      active.push({ ...item.historyItem });
    }
    return active;
  }

  /**
   * Directly inspects both `currentRunningTask` and the entire pending `queue`
   * array so callers are never blinded when >= 50 tasks are queued behind a job.
   */
  public hasActiveOrQueuedTask(predicate: (item: QueuedTaskItem) => boolean): boolean {
    if (this.currentRunningTask && predicate({ ...this.currentRunningTask })) {
      return true;
    }
    for (const item of this.queue) {
      if (predicate({ ...item.historyItem })) {
        return true;
      }
    }
    return false;
  }

  public getStatus(): QueueStatus {
    return {
      isRunning: this.isProcessing,
      isStopped: this.isStopped,
      stopEpoch: this.stopEpoch,
      currentTask: this.currentRunningTask,
      pendingCount: this.queue.length,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
      tasks: this.taskHistory.slice(-50), // Last 50 items
    };
  }
}

export const taskQueue = SequentialTaskQueue.getInstance();

export function getQueueStopEpoch(): number {
  const queueEpoch =
    typeof taskQueue.getStopEpoch === "function"
      ? Number(taskQueue.getStopEpoch() ?? 0)
      : Number(taskQueue.getStatus()?.stopEpoch ?? 0);
  const procEpoch = (process as unknown as { __mindxQueueStopEpoch?: number })
    ?.__mindxQueueStopEpoch;
  if (typeof procEpoch === "number" && Number.isFinite(procEpoch)) {
    return Math.max(queueEpoch, procEpoch);
  }
  return queueEpoch;
}

export function isQueueEmergencyStopped(startStopEpoch?: number): boolean {
  if (
    taskQueue.getStatus().isStopped ||
    (process as unknown as { __mindxQueueStopped?: boolean })?.__mindxQueueStopped === true
  ) {
    return true;
  }
  if (typeof startStopEpoch === "number" && getQueueStopEpoch() !== startStopEpoch) {
    return true;
  }
  return false;
}

export function isQueueStoppedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /QUEUE_STOPPED/i.test(msg);
}

const globalForActiveSaveComments = globalThis as unknown as {
  __mindxActiveSaveCommentKeys?: Set<string>;
};

function getActiveSaveCommentKeySet(): Set<string> {
  if (!globalForActiveSaveComments.__mindxActiveSaveCommentKeys) {
    globalForActiveSaveComments.__mindxActiveSaveCommentKeys = new Set<string>();
  }
  return globalForActiveSaveComments.__mindxActiveSaveCommentKeys;
}

function buildSaveCommentSessionKey(classId: string, sessionId: string): string {
  return `${String(classId || "").trim().toUpperCase()}::${String(sessionId || "").trim()}`;
}

/**
 * Tracks active SAVE_COMMENTS execution per (classId, sessionId) in globalThis
 * so HMR reloads on the live server stay consistent with SequentialTaskQueue.
 */
export function markSaveCommentsSessionRunning(
  classId: string,
  sessionId: string,
  running: boolean
): void {
  const key = buildSaveCommentSessionKey(classId, sessionId);
  const keySet = getActiveSaveCommentKeySet();
  if (running) {
    keySet.add(key);
  } else {
    keySet.delete(key);
  }
}

/**
 * Checks whether a SAVE_COMMENTS task for the given class/session is currently
 * running or queued via both the globalThis marker and SequentialTaskQueue status.
 */
export function isSaveCommentsSessionRunning(classId: string, sessionId?: string): boolean {
  const normClass = String(classId || "").trim().toUpperCase();
  const normSess = typeof sessionId === "string" ? sessionId.trim() : "";
  if (!normClass) return false;

  const keySet = getActiveSaveCommentKeySet();
  if (normSess) {
    if (keySet.has(buildSaveCommentSessionKey(normClass, normSess))) {
      return true;
    }
  } else {
    const prefix = `${normClass}::`;
    for (const k of keySet) {
      if (k.startsWith(prefix)) return true;
    }
  }

  const matchesTask = (item?: QueuedTaskItem | null): boolean => {
    if (!item || item.jobType !== "SAVE_COMMENTS") return false;
    if (item.status !== "RUNNING" && item.status !== "PENDING") return false;
    const itemClass = String(item.classId || "").trim().toUpperCase();
    if (itemClass !== normClass) return false;
    if (normSess && String(item.sessionId || "").trim() !== normSess) return false;
    return true;
  };

  try {
    if (typeof taskQueue?.hasActiveOrQueuedTask === "function") {
      return taskQueue.hasActiveOrQueuedTask(matchesTask);
    }
    const status = taskQueue?.getStatus?.();
    if (!status) return false;
    if (matchesTask(status.currentTask)) return true;
    if (Array.isArray(status.tasks) && status.tasks.some((t) => matchesTask(t))) {
      return true;
    }
  } catch {
    // Ignore status inspection errors in mocked environments
  }

  return false;
}
