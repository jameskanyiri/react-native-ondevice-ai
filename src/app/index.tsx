import { SymbolView } from 'expo-symbols';
import { useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  GEMMA4_E2B_TOKENIZER,
  GEMMA4_E2B_TOKENIZER_CONFIG,
  GEMMA4_E2B_XNNPACK_MODEL,
  useLLM,
  type Message
} from 'react-native-executorch';

import { SYSTEM_PROMPT } from '@/constants/prompt';
import { ChatMessage, ToolMessage } from '@/types/chat';
import { executeTool, TOOL_DEFINATIONS } from '@/tools/weather';
import { parseToolCalls, stripToolMarkup } from '@/utils/toolCall';

/**
 * Tool cards are UI-only; the model conversation is built from just the
 * user/assistant text turns (the tool result is fed back via a TOOL_RESULT turn).
 */
function toModelMessages(history: ChatMessage[]): Message[] {
  return history
    .filter((m): m is Extract<ChatMessage, { role: 'user' | 'assistant' }> =>
      m.role === 'user' || m.role === 'assistant')
    .map((m) => ({ role: m.role, content: m.content }));
}

/** Render tool arguments as a compact `key: value, key: value` line. */
function formatToolArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ');
}

/** Render a tool result as readable `key: value` lines, falling back to raw text. */
function formatToolResult(result: string): string {
  try {
    const parsed = JSON.parse(result);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>)
        .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
        .join('\n');
    }
  } catch {
    // not JSON — show as-is
  }
  return result;
}

const USER_NAME = 'James';


export default function HomeScreen() {
  const [input, setInput] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const scrollRef = useRef<ScrollView>(null);

  // Initialize the LLM model
  const llm = useLLM({
    model: {
      modelName: 'gemma4-e2b',
      modelSource: GEMMA4_E2B_XNNPACK_MODEL,
      tokenizerSource: GEMMA4_E2B_TOKENIZER,
      tokenizerConfigSource: GEMMA4_E2B_TOKENIZER_CONFIG,
    },
  });



  const hasText = input.trim().length > 0;
  const hasConversation = messages.length > 0 || llm.isGenerating;
  const progress = Math.round(llm.downloadProgress * 100);

  async function handleSend() {
    // Remove whitespace fron the beginning and end of user message
    const text = input.trim();

    // Do not generate when the input is empty, the model is not ready
    // or another response is being generated
    if (!text || !llm.isReady || llm.isGenerating) return;

    // user message
    const userMessage: ChatMessage = {
      role: 'user',
      content: text,
    }

    //Combine previous conversation plus the latest user message
    const updatedMessageHistory: ChatMessage[] = [...messages, userMessage];

    setInput('');
    setMessages(updatedMessageHistory)

    // Construct the chat messages because functional generation require the complete conversation
    // including the system prompt. Tool cards are excluded — only text turns go to the model.
    const chat: Message[] = [
      {
        role: "system",
        content: SYSTEM_PROMPT,
      },
      ...toModelMessages(updatedMessageHistory)
    ];

    try {

      /**
       * First generation
       * this help us know if the model called a tool or not
       */
      const firstResponse = await llm.generate(chat, TOOL_DEFINATIONS,);

      /**
       * Parse a complete output after the generation finishes.
       * Gemma emits tool calls in its own native format (`<|tool_call>...`),
       * which parseToolCalls understands (with a JSON fallback).
       */
      const toolCalls = parseToolCalls(firstResponse);

      /**
       * If no tool call was requested, the first response is already
       * the final assistant answer
       */
      if (toolCalls.length == 0) {
        const finalResponse = stripToolMarkup(firstResponse)

        if (!finalResponse) {
          return;
        }

        setMessages((previousMessages) => [
          ...previousMessages,
          {
            role: "assistant",
            content: finalResponse
          }
        ]);

        return;
      }


      /**
       * IF we have tool call execute the requested tool call
       */
      const toolResults = await Promise.all(
        toolCalls.map(async (toolCall) => {
          const result = await executeTool(toolCall);

          return {
            toolName: toolCall.toolName,
            result: result
          }
        })
      )

      // Surface each tool call in the chat as a card (UI only)
      const toolMessages: ToolMessage[] = toolCalls.map((toolCall, index) => ({
        role: "tool",
        toolName: toolCall.toolName,
        args: (toolCall.arguments ?? {}) as Record<string, unknown>,
        status: toolResults[index].result !== null ? "done" : "error",
        result: toolResults[index].result ?? undefined,
      }));

      setMessages((previousMessages) => [...previousMessages, ...toolMessages]);

      const validResults = toolResults.filter((item): item is {
        toolName: string;
        result: string;
      } => item.result !== null,);

      if (validResults.length === 0) {
        throw new Error("The requested tools could not be executed")
      }

      const toolResultMessage = validResults.map(({ toolName, result }) => `Tool:  ${toolName} \n Result: ${result}`,
      ).join("\n\n");


      /***
       * Second generation
       * Give the tool result back to the model and ask it to formulate the
       * final answer. We don't replay the raw native tool-call markup as an
       * assistant turn (it re-tokenizes badly); the TOOL_RESULT message carries
       * the tool name and data, which is enough context to answer. No tools are
       * passed here so the model answers instead of calling another tool.
       */
      const finalChat: Message[] = [
        ...chat,
        {
          role: "user",
          content: [
            "TOOL_RESULT",
            toolResultMessage,
            "Use this to reason about the user request"
          ].join('\n\n')
        }
      ]

      const finalResponse = stripToolMarkup(await llm.generate(finalChat))

      // Nothing usable came back — leave the conversation as-is
      if (!finalResponse) {
        return;
      }

      // Construct assistant message from the reply
      const assistantMessage: ChatMessage = {
        role: "assistant",
        content: finalResponse
      }

      //Update the state
      
      setMessages((previousMessages) => [
        ...previousMessages,
        assistantMessage
      ]);

    } catch (error) {
      console.error(error);

      setMessages((previousMessages) => [
        ...previousMessages,
        {
          role: "assistant",
          content: "something went wrong generating a reply"
        }
      ])
    }


  }

  function handleStop() {
    try {
      llm.interrupt();
    } catch (error) {
      console.error(error);
    }
  }

  function handleNewChat() {
    if (llm.isGenerating) return;
    setMessages([]);
    setInput('');
  }

  return (
    <SafeAreaView style={styles.safeArea} edges={['top', 'bottom']}>
      {/* Top bar */}
      <View style={styles.topBar}>
        <Pressable style={styles.circleButton} hitSlop={8}>
          <SymbolView name="line.3.horizontal" size={20} tintColor="#3C4043" />
        </Pressable>

        <View style={styles.modelSelector}>
          <Text style={styles.modelName}>Gemma 4</Text>
          <Text style={styles.modelVariant}> On-device</Text>
          <SymbolView
            name="chevron.down"
            size={13}
            tintColor="#5F6368"
            style={styles.modelChevron}
          />
        </View>

        <Pressable
          style={[styles.circleButton, !messages.length && styles.circleButtonMuted]}
          hitSlop={8}
          onPress={handleNewChat}>
          <SymbolView name="square.and.pencil" size={19} tintColor="#3C4043" />
        </Pressable>
      </View>

      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        keyboardVerticalOffset={8}>
        {hasConversation ? (
          <ScrollView
            ref={scrollRef}
            style={styles.flex}
            contentContainerStyle={styles.chatContent}
            keyboardShouldPersistTaps="handled"
            onContentSizeChange={() =>
              scrollRef.current?.scrollToEnd({ animated: true })
            }>
            {messages.map((m, i) =>
              m.role === 'user' ? (
                <View key={i} style={styles.userRow}>
                  <View style={styles.userBubble}>
                    <Text style={styles.userText}>{m.content}</Text>
                  </View>
                </View>
              ) : m.role === 'tool' ? (
                <View key={i} style={styles.assistantRow}>
                  <SymbolView
                    name="wrench.and.screwdriver.fill"
                    size={18}
                    tintColor="#4285F4"
                    style={styles.assistantSparkle}
                  />
                  <View style={styles.toolCard}>
                    <View style={styles.toolHeader}>
                      <Text style={styles.toolName}>{m.toolName}</Text>
                      <View
                        style={[
                          styles.toolStatusPill,
                          m.status === 'error' && styles.toolStatusPillError,
                        ]}>
                        <Text
                          style={[
                            styles.toolStatusText,
                            m.status === 'error' && styles.toolStatusTextError,
                          ]}>
                          {m.status === 'error' ? 'Failed' : 'Called'}
                        </Text>
                      </View>
                    </View>

                    {Object.keys(m.args).length > 0 ? (
                      <Text style={styles.toolArgs}>{formatToolArgs(m.args)}</Text>
                    ) : null}

                    {m.result ? (
                      <Text style={styles.toolResult}>{formatToolResult(m.result)}</Text>
                    ) : null}
                  </View>
                </View>
              ) : (
                <View key={i} style={styles.assistantRow}>
                  <SymbolView
                    name="sparkle"
                    size={20}
                    tintColor="#4285F4"
                    style={styles.assistantSparkle}
                  />
                  <Text style={styles.assistantText}>{m.content}</Text>
                </View>
              )
            )}

            {llm.isGenerating ? (
              <View style={styles.assistantRow}>
                <SymbolView
                  name="sparkle"
                  size={20}
                  tintColor="#4285F4"
                  style={styles.assistantSparkle}
                />
                {llm.response ? (
                  <Text style={styles.assistantText}>{llm.response}</Text>
                ) : (
                  <ActivityIndicator size="small" color="#5F6368" style={styles.thinking} />
                )}
              </View>
            ) : null}
          </ScrollView>
        ) : (
          <View style={styles.emptyState}>
            <SymbolView
              name="sparkle"
              size={44}
              tintColor="#4285F4"
              style={styles.heroSparkle}
            />
            {llm.isReady ? (
              <Text style={styles.greeting}>What's next, {USER_NAME}?</Text>
            ) : (
              <>
                <Text style={styles.greeting}>Preparing Gemma…</Text>
                <View style={styles.progressTrack}>
                  <View style={[styles.progressFill, { width: `${progress}%` }]} />
                </View>
                <Text style={styles.progressLabel}>Downloading model · {progress}%</Text>
              </>
            )}
            {llm.error ? (
              <Text style={styles.errorText}>{String(llm.error)}</Text>
            ) : null}
          </View>
        )}

        {/* Composer */}
        <View style={styles.composerWrap}>
          <View style={styles.composer}>
            <Pressable style={styles.composerIcon} hitSlop={6} onPress={handleNewChat}>
              <SymbolView name="plus" size={22} tintColor="#5F6368" />
            </Pressable>

            <TextInput
              value={input}
              onChangeText={setInput}
              placeholder={llm.isReady ? 'Ask Gemma' : 'Loading model…'}
              placeholderTextColor="#9AA0A6"
              editable={llm.isReady}
              multiline
              style={styles.textInput}
              onSubmitEditing={handleSend}
            />

            {!hasText && !llm.isGenerating ? (
              <Pressable style={styles.composerIcon} hitSlop={6}>
                <SymbolView name="mic.fill" size={20} tintColor="#5F6368" />
              </Pressable>
            ) : null}

            {llm.isGenerating ? (
              <Pressable style={styles.stopButton} onPress={handleStop} hitSlop={6}>
                <SymbolView name="stop.fill" size={16} tintColor="#FFFFFF" />
              </Pressable>
            ) : hasText ? (
              <Pressable
                style={styles.sendButton}
                onPress={handleSend}
                disabled={!llm.isReady}
                hitSlop={6}>
                <SymbolView name="arrow.up" size={18} tintColor="#FFFFFF" />
              </Pressable>
            ) : (
              <View style={styles.voiceButton}>
                <SymbolView name="waveform" size={18} tintColor="#4285F4" />
              </View>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  safeArea: {
    flex: 1,
    backgroundColor: '#FFFFFF',
  },
  topBar: {
    height: 52,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  circleButton: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F6F7F8',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#E6E7E9',
  },
  circleButtonMuted: {
    opacity: 0.55,
  },
  modelSelector: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  modelName: {
    fontSize: 19,
    fontWeight: '600',
    color: '#1F1F1F',
  },
  modelVariant: {
    fontSize: 19,
    fontWeight: '400',
    color: '#9AA0A6',
  },
  modelChevron: {
    marginLeft: 4,
    marginTop: 2,
  },
  // Empty state
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    paddingBottom: 40,
  },
  heroSparkle: {
    marginBottom: 20,
  },
  greeting: {
    fontSize: 32,
    fontWeight: '400',
    color: '#1F1F1F',
    textAlign: 'center',
    letterSpacing: -0.3,
  },
  progressTrack: {
    marginTop: 24,
    width: 180,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#EDEEF0',
    overflow: 'hidden',
  },
  progressFill: {
    height: 4,
    borderRadius: 2,
    backgroundColor: '#4285F4',
  },
  progressLabel: {
    marginTop: 10,
    fontSize: 13,
    color: '#9AA0A6',
  },
  errorText: {
    marginTop: 16,
    fontSize: 13,
    color: '#C5221F',
    textAlign: 'center',
  },
  // Chat
  chatContent: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 16,
    gap: 18,
  },
  userRow: {
    alignItems: 'flex-end',
  },
  userBubble: {
    maxWidth: '82%',
    backgroundColor: '#E9EEF6',
    paddingHorizontal: 16,
    paddingVertical: 11,
    borderRadius: 20,
    borderBottomRightRadius: 6,
  },
  userText: {
    fontSize: 16,
    lineHeight: 23,
    color: '#1F1F1F',
  },
  assistantRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingRight: 8,
  },
  assistantSparkle: {
    marginTop: 3,
    marginRight: 10,
  },
  assistantText: {
    flex: 1,
    fontSize: 16,
    lineHeight: 25,
    color: '#1F1F1F',
  },
  thinking: {
    marginTop: 2,
  },
  // Tool call card
  toolCard: {
    flex: 1,
    backgroundColor: '#F6F9FE',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#D6E2F5',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 11,
    gap: 6,
  },
  toolHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  toolName: {
    fontSize: 14,
    fontWeight: '600',
    color: '#1A73E8',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  toolStatusPill: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    backgroundColor: '#E3ECFB',
  },
  toolStatusPillError: {
    backgroundColor: '#FCE8E6',
  },
  toolStatusText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#1A73E8',
  },
  toolStatusTextError: {
    color: '#C5221F',
  },
  toolArgs: {
    fontSize: 13,
    lineHeight: 18,
    color: '#3C4043',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  toolResult: {
    fontSize: 13,
    lineHeight: 19,
    color: '#5F6368',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#D6E2F5',
    paddingTop: 6,
  },
  // Composer
  composerWrap: {
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 6,
  },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    backgroundColor: '#FFFFFF',
    borderRadius: 28,
    paddingLeft: 8,
    paddingRight: 8,
    paddingVertical: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#E6E7E9',
    shadowColor: '#000000',
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
  },
  composerIcon: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textInput: {
    flex: 1,
    fontSize: 17,
    color: '#1F1F1F',
    paddingHorizontal: 6,
    paddingVertical: 9,
    maxHeight: 120,
  },
  sendButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#4285F4',
  },
  stopButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1F1F1F',
  },
  voiceButton: {
    width: 38,
    height: 38,
    borderRadius: 19,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#E8F0FE',
  },
});
