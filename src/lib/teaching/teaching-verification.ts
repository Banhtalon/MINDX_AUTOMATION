// API responses carry this error as text, including in multi-class workflows.
export const TEACHING_VERIFICATION_MESSAGE =
  "Teaching đang yêu cầu xác minh truy cập. Hãy mở Teaching và kiểm tra dữ liệu trước khi thử lại.";

export function isTeachingVerificationRequired(error: unknown): boolean {
  const message = error instanceof Error ? error.message : error;
  return typeof message === "string" && message.includes(TEACHING_VERIFICATION_MESSAGE);
}
