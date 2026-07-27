export type UserMessage = {
    role: 'user',
    content: string
}

export type AssistantMessage = {
    role: 'assistant',
    content: string
}

/**
 * UI-only message that surfaces a tool invocation in the chat. It is never sent
 * to the model — the tool result is fed back through a separate TOOL_RESULT turn.
 */
export type ToolMessage = {
    role: 'tool',
    toolName: string,
    args: Record<string, unknown>,
    status: 'running' | 'done' | 'error',
    result?: string
}

export type ChatMessage = UserMessage | AssistantMessage | ToolMessage
