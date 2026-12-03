/** Decoded document size cap. Web and app read this from GET /upload. */
export const MAX_DOCUMENT_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * JSON body must fit the base64 document plus the upload envelope.
 * Base64 expands binary by 4/3.
 */
export const MAX_JSON_BODY_BYTES =
  Math.ceil((MAX_DOCUMENT_UPLOAD_BYTES * 4) / 3) + 256 * 1024;

export function formatUploadSize(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    const rounded = Math.round(mb * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded} MB` : `${rounded.toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function uploadLimitsPayload() {
  const maxFileLabel = formatUploadSize(MAX_DOCUMENT_UPLOAD_BYTES);
  return {
    message: "You are ready to upload",
    maxFileBytes: MAX_DOCUMENT_UPLOAD_BYTES,
    maxFileLabel,
  };
}

export function fileTooLargeBody() {
  const limits = uploadLimitsPayload();
  return {
    error: `This file is too large. The maximum upload size is ${limits.maxFileLabel}.`,
    code: "FILE_TOO_LARGE",
    maxFileBytes: limits.maxFileBytes,
    maxFileLabel: limits.maxFileLabel,
  };
}

export function exceedsUploadLimit(byteLength: number): boolean {
  return byteLength > MAX_DOCUMENT_UPLOAD_BYTES;
}
