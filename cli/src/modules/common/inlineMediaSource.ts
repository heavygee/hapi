/** How generated media entered the session (v1 provenance seed for #956 / artifact follow-up). */
export type InlineMediaIngress = 'mcp' | 'acp' | 'tool_result';

export type InlineMediaSource = {
    ingress: InlineMediaIngress;
    flavor?: string;
    toolCallId?: string;
    toolName?: string;
};

// Fork-only wire parser for inline media provenance. Upstream's copy of this
// module carries the TYPES alone, so taking upstream's version dropped the
// function outright — the fork's two tests for it then failed with
// "inlineMediaSourceFromWire is not a function" rather than anything that
// looked like lost content. Tolerates the snake_case and legacy `path` spellings
// the CLI actually receives.
export function inlineMediaSourceFromWire(value: unknown): InlineMediaSource | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const record = value as Record<string, unknown>;
    const ingress = record.ingress ?? record.path;
    if (ingress !== 'mcp' && ingress !== 'acp' && ingress !== 'tool_result') return undefined;
    const flavor = typeof record.flavor === 'string' ? record.flavor : undefined;
    const toolCallId = typeof record.toolCallId === 'string'
        ? record.toolCallId
        : typeof record.tool_call_id === 'string'
            ? record.tool_call_id
            : undefined;
    const toolName = typeof record.toolName === 'string'
        ? record.toolName
        : typeof record.tool_name === 'string'
            ? record.tool_name
            : undefined;
    return { ingress, flavor, toolCallId, toolName };
}
