export const CURSOR_AUTO_RETRY_LIMIT = 3;

// Graft of both sides — the prefixes are deliberately NOT collapsed back into
// `(?:T|RetriableError)`, which is what upstream's form does.
//
// FORK (c11c027c7): RetriableError:[resource_exhausted] is Cursor
// capacity/"high load" (forum + classifier transient:true) — retry like
// canceled/unavailable. `Error: T: [resource_exhausted]` stays OUT: that form is
// hard quota in the classifier (transient:false), and retrying would hide the
// actionable quota message. The terminal path stamps Blocked instead. Collapsing
// the two prefixes would silently start retrying hard quota.
//
// UPSTREAM (117d5436e, #2821): "Stream ended without turnEnded" is a retryable
// stream drop — applies to BOTH prefixes, so it is listed under each.
const RETRYABLE_CURSOR_ERROR = /(?:Error: RetriableError: (?:\[(?:canceled|deadline_exceeded|unavailable|resource_exhausted)\]|Stream ended without turnEnded)|Error: T: (?:\[(?:canceled|deadline_exceeded|unavailable)\]|Stream ended without turnEnded)|http\/(?:1\.1|2).*stream closed|connection (?:reset|stalled|closed)|ACP request 'session\/prompt' timed out after \d+ms)/i;
// Upstream's form, kept over the fork's `^[ \t]*`: 4+ spaces or a tab is
// CommonMark indented code (a quoted example), same as the classifier. Strictly
// more correct than matching any leading whitespace.
const INLINE_CURSOR_ERROR = /^ {0,3}Error: (?:T|RetriableError):/im;

export function isRetryableCursorError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return RETRYABLE_CURSOR_ERROR.test(message);
}

export function stripRetryableCursorError(text: string): string | null {
    const marker = INLINE_CURSOR_ERROR.exec(text);
    if (!marker || !isRetryableCursorError(text.slice(marker.index))) return null;
    const before = text.slice(0, marker.index);
    if ((before.match(/^[ \t]{0,3}(?:```|~~~)/gm)?.length ?? 0) % 2 === 1) return null;
    return text.slice(0, marker.index).trimEnd();
}
