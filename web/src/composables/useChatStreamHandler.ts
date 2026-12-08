import { markRaw, nextTick, type Ref, triggerRef } from 'vue'
import { useI18n } from 'vue-i18n'
import { ensureRagPipelineHistoryStream } from '@/utils/rag-pipeline-history'

export type ChatMessage = Record<string, unknown>

// 尝试将工具输出字符串解析为 JSON 对象（kb_search 等返回 {total, hits} 结构化结果，
// 解析后供步骤摘要展示使用）；解析失败返回 null（工具输出可能被后端截断，非合法 JSON）
function tryParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const text = raw.trim()
  if (!text.startsWith('{') && !text.startsWith('[')) return null
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

export interface UseChatStreamHandlerOptions {
  messagesList: ChatMessage[]
  loading: Ref<boolean>
  isReplying: Ref<boolean>
  currentAssistantMessageId: Ref<string>
  fullContent: Ref<string>
  isAgentStreamSession: () => boolean
  scrollToBottom: (force?: boolean) => void
  onReplyComplete?: (content: string) => void
  onTurnComplete?: (message: ChatMessage) => void
  onError?: (message: string) => void
  /** Main chat: keep the last incomplete message reactive for continue-stream. */
  preserveIncompleteStreamReactive?: boolean
  isFirstEnter?: Ref<boolean>
  scrollContainer?: Ref<HTMLElement | null>
  onAfterMsgList?: () => void | Promise<void>
  onAgentQuery?: (
    data: ChatMessage,
    existingMessage: ChatMessage | undefined,
    created: boolean,
  ) => void
  onMessageCreated?: (message: ChatMessage) => void
  onMessageUpdated?: (message: ChatMessage, payload?: ChatMessage) => void
  onAgentAnswerDone?: (message: ChatMessage) => void
  onAgentChunkBound?: (message: ChatMessage, created: boolean) => void
  debug?: boolean
}

export function useChatStreamHandler(options: UseChatStreamHandlerOptions) {
  const { t } = useI18n()
  const {
    messagesList,
    loading,
    isReplying,
    currentAssistantMessageId,
    fullContent,
    isAgentStreamSession,
    scrollToBottom,
    onReplyComplete,
    onTurnComplete,
    onError,
    preserveIncompleteStreamReactive = false,
    isFirstEnter,
    scrollContainer,
    onAfterMsgList,
    onAgentQuery,
    onMessageCreated,
    onMessageUpdated,
    onAgentAnswerDone,
    onAgentChunkBound,
    debug = false,
  } = options

  const log = (...args: unknown[]) => {
    if (debug) console.log(...args)
  }

  const findLastMessage = (predicate: (item: ChatMessage) => boolean) => {
    for (let i = messagesList.length - 1; i >= 0; i--) {
      const item = messagesList[i]
      if (predicate(item)) return item
    }
    return undefined
  }

  /** Incomplete assistant row for the current turn (must be the list tail). */
  const getTrailingIncompleteAssistant = () => {
    const last = messagesList[messagesList.length - 1]
    if (last?.role === 'assistant' && !last.is_completed) return last
    return undefined
  }

  /** 消息是否已被用户主动停止（markAssistantStopped 同步标记：is_completed + stop 事件） */
  const isMessageStopped = (message: ChatMessage): boolean => {
    if (message.is_completed) return true
    const stream = message.agentEventStream as ChatMessage[] | undefined
    return !!stream?.some((e) => e.type === 'stop')
  }

  const markAssistantStopped = (message: ChatMessage) => {
    if (!message || message.is_completed) return
    message.is_completed = true
    if (message.agentEventStream) {
      const stream = message.agentEventStream as ChatMessage[]
      // 将未收尾的进行中步骤（tool_call 无结果）标记为已取消：
      // 停止后后端不再推送结果事件，否则 RAG 检索进度 / Agent 工具步骤会永远停留在
      // "正在检索知识库…"之类的 pending 状态（外层已折叠为"检索完成"，展开后对不上）。
      for (const ev of stream) {
        if (ev.type === 'tool_call' && ev.pending) {
          ev.pending = false
          ev.canceled = true
        }
        // 状态机事件收尾：结束"进行中"展示
        if (ev.type === 'state') {
          ev.pending = false
        }
      }
    }
    if (message.isAgentMode) {
      if (!message.agentEventStream) message.agentEventStream = []
      const stream = message.agentEventStream as ChatMessage[]
      // 将尚未收尾的 answer 事件标记为 done，确保工具栏按钮正常显示
      for (const ev of stream) {
        if (ev.type === 'answer' && !ev.done && !ev.superseded) {
          ev.done = true
        }
      }
      if (!stream.some((e) => e.type === 'stop')) {
        stream.push({
          type: 'stop',
          timestamp: Date.now(),
          reason: 'user_requested',
        })
      }
    }
  }

  /** Finalize any in-flight assistant rows before a new user query is sent. */
  const prepareForNewOutgoingMessage = () => {
    for (const msg of messagesList) {
      if (msg.role === 'assistant' && !msg.is_completed) {
        markAssistantStopped(msg)
      }
    }
    fullContent.value = ''
    currentAssistantMessageId.value = ''
  }

  /** Create a placeholder assistant message to show RAG pipeline progress immediately. */
  const createPendingAssistantMessage = (userQuery: string) => {
    const placeholderId = `pending-${Date.now()}`
    const isAgentMode = isAgentStreamSession()
    
    // Create simulated tool_call events for RAG pipeline progress display
    const simulatedEvents: Array<Record<string, unknown>> = []
    if (!isAgentMode) {
      // Simulate query_understand step
      simulatedEvents.push({
        type: 'tool_call',
        tool_call_id: `${placeholderId}-query-understand`,
        tool_name: 'query_understand',
        pending: false,
        success: true,
        timestamp: Date.now(),
      })
      
      // Simulate knowledge_search step (pending initially)
      simulatedEvents.push({
        type: 'tool_call',
        tool_call_id: `${placeholderId}-knowledge-search`,
        tool_name: 'knowledge_search',
        pending: true,
        timestamp: Date.now() + 100,
      })
    }
    
    const placeholderMessage: ChatMessage = {
      id: placeholderId,
      request_id: placeholderId,
      role: 'assistant',
      content: '',
      isAgentMode: isAgentMode,
      isRagMode: !isAgentMode, // Show RAG pipeline progress for non-agent mode
      is_completed: false,
      agentEventStream: simulatedEvents,
      _eventMap: new Map(),
      _pendingToolCalls: new Map(),
      knowledge_references: [],
      isPendingPlaceholder: true,
    }
    messagesList.push(placeholderMessage)
    onMessageCreated?.(placeholderMessage)
    loading.value = false
    scrollToBottom(true)
    log('[Placeholder] Created pending assistant message with simulated events:', placeholderId)
    return placeholderMessage
  }

  /** Remove placeholder message when real stream starts. */
  const removePendingPlaceholder = () => {
    const idx = messagesList.findIndex(
      (m) => m.role === 'assistant' && m.isPendingPlaceholder,
    )
    if (idx !== -1) {
      messagesList.splice(idx, 1)
      log('[Placeholder] Removed pending placeholder message')
    }
  }

  /** Update knowledge_search step to completed state with search results. */
  const updateKnowledgeSearchStep = (message: ChatMessage, searchResults: unknown[]) => {
    log('[UpdateKnowledgeSearch] Called with searchResults:', searchResults.length)
    if (!message.agentEventStream || !Array.isArray(message.agentEventStream)) {
      log('[UpdateKnowledgeSearch] agentEventStream is not an array')
      return
    }
    
    log('[UpdateKnowledgeSearch] agentEventStream:', message.agentEventStream)
    const searchStepIndex = message.agentEventStream.findIndex(
      (event: Record<string, unknown>) => event.type === 'tool_call' && event.tool_name === 'knowledge_search'
    )
    
    log('[UpdateKnowledgeSearch] searchStepIndex:', searchStepIndex)
    if (searchStepIndex !== -1) {
      // Add tool_data with search results summary
      const kbCounts: Record<string, number> = {}
      let docCount = 0
      
      searchResults.forEach((result: any) => {
        docCount++
        const key = result.knowledge_id || result.knowledge_title || 'document'
        kbCounts[key] = (kbCounts[key] || 0) + 1
      })
      
      // Create a new object to ensure reactivity
      const updatedStep = {
        ...message.agentEventStream[searchStepIndex],
        pending: false,
        success: true,
        tool_data: {
          count: searchResults.length,
          doc_count: docCount,
          kb_counts: kbCounts,
          results: searchResults,
        },
      }
      
      log('[UpdateKnowledgeSearch] Updated step:', updatedStep)
      
      // Create a new array to trigger Vue reactivity
      const newStream = [...message.agentEventStream]
      newStream[searchStepIndex] = updatedStep
      message.agentEventStream = newStream
      
      log('[UpdateKnowledgeSearch] Updated agentEventStream with new array')
    }
  }

  /** Mark the assistant row being stopped without clearing its id (stop API still needs it). */
  const markInFlightAssistantStopped = (messageId?: string) => {
    let target: ChatMessage | undefined
    if (messageId) {
      target = messagesList.find(
        (m) => m.id === messageId || m.request_id === messageId,
      )
    }
    if (!target) target = getTrailingIncompleteAssistant()
    if (target) markAssistantStopped(target)
    fullContent.value = ''
  }

  const extractKnowledgeReferences = (data: ChatMessage) => {
    const dataPayload = data.data as ChatMessage | undefined
    // The knowledge-chat backend serializes the References field as
    // "references" (see sseEvent.References json tag), but the agent-chat
    // path nests it under data.references / data.knowledge_references.
    // Check all possible field names so references are never silently
    // dropped (which would prevent the assistant placeholder from being
    // created before the first answer chunk arrives).
    const refs =
      data.knowledge_references ||
      data.references ||
      dataPayload?.references ||
      dataPayload?.knowledge_references ||
      []
    return Array.isArray(refs) ? refs : []
  }

  /** Match the in-flight assistant row by request id or assistant message id. */
  const resolveActiveAssistantMessage = (data: ChatMessage) => {
    const dataId = data.id as string | undefined
    const assistantId =
      (data.assistant_message_id as string | undefined) ||
      currentAssistantMessageId.value ||
      undefined

    const matched = findLastMessage((item) => {
      if (item.role !== 'assistant') return false
      if (dataId && (item.request_id === dataId || item.id === dataId)) return true
      if (assistantId && (item.id === assistantId || item.request_id === assistantId)) return true
      return false
    })
    if (matched) return matched

    return getTrailingIncompleteAssistant()
  }

  const applyKnowledgeReferences = (data: ChatMessage) => {
    const refs = extractKnowledgeReferences(data)
    log('[References] Received references:', refs.length, refs)
    
    // Always find or create message, even with empty refs
    let message = resolveActiveAssistantMessage(data)
    const created = !message
    if (!message) {
      // Check for pending placeholder first
      const placeholderIdx = messagesList.findIndex(
        (m) => m.role === 'assistant' && m.isPendingPlaceholder,
      )
      if (placeholderIdx !== -1) {
        message = messagesList[placeholderIdx] as ChatMessage
        const rowId = (data.id as string | undefined) || currentAssistantMessageId.value
        if (rowId) {
          message.id = rowId
          message.request_id = rowId
        }
        message.isPendingPlaceholder = false
        ensureAgentMessageShell(message, data.id as string | undefined)
        log('[References] Using pending placeholder message')
      } else {
        const rowId = (data.id as string | undefined) || currentAssistantMessageId.value
        message = {
          id: rowId,
          request_id: rowId,
          role: 'assistant',
          content: '',
          showThink: false,
          thinkContent: '',
          thinking: false,
          is_completed: false,
          knowledge_references: [],
        }
        ensureAgentMessageShell(message, data.id as string | undefined)
        messagesList.push(message)
        onMessageCreated?.(message)
        loading.value = false
      }
    } else {
      ensureAgentMessageShell(message, data.id as string | undefined)
    }

    message.knowledge_references = refs.slice()
    
    // Update knowledge_search step in RAG pipeline progress
    if (message.agentEventStream && Array.isArray(message.agentEventStream)) {
      log('[References] Updating knowledge_search step, agentEventStream length:', message.agentEventStream.length)
      updateKnowledgeSearchStep(message, refs)
    }
    
    if (created) onAgentChunkBound?.(message, true)
    onMessageUpdated?.(message, data)
    log('[References] Saved to message, count:', refs.length)
    return message
  }

  const ensureAgentMessageShell = (message: ChatMessage, requestId?: string) => {
    message.isAgentMode = true
    if (!isAgentStreamSession()) {
      message.isRagMode = true
    }
    if (!message.agentEventStream) message.agentEventStream = []
    if (!message._eventMap) message._eventMap = new Map()
    if (!message._pendingToolCalls) message._pendingToolCalls = new Map()
    if (requestId) {
      if (!message.id) message.id = requestId
      if (!message.request_id) message.request_id = requestId
    }
  }

  const shouldRenderAssistantMessage = (session: ChatMessage) => {
    if (!session?.isAgentMode) return true
    if (!session.is_completed) return true
    const stream = session.agentEventStream
    if (Array.isArray(stream) && stream.length > 0) return true
    if (Array.isArray(session.knowledge_references) && session.knowledge_references.length > 0) {
      return true
    }
    return false
  }

  const shouldShowGlobalTypingIndicator = (
    messages: ChatMessage[],
    isLoading: boolean,
    isRecovering = false,
  ) => {
    if (!isLoading && !isRecovering) return false
    const last = messages[messages.length - 1]
    if (last?.role === 'assistant' && last?.isAgentMode && !last?.is_completed) {
      return false
    }
    return true
  }

  /** Quick-answer sessions: restore flags lost after history reload. */
  const restoreQuickAnswerFlags = (item: ChatMessage) => {
    if (isAgentStreamSession() || item.role !== 'assistant') return
    item.isRagMode = true
    if (
      item.agent_steps &&
      Array.isArray(item.agent_steps) &&
      item.agent_steps.length > 0
    ) {
      item.isAgentMode = true
      item.hideContent = true
    }
    ensureRagPipelineHistoryStream(item as Parameters<typeof ensureRagPipelineHistoryStream>[0])
    if (item.isRagMode && item.agentEventStream) {
      item.agentEventStream = markRaw(item.agentEventStream as object)
    }
  }

  const recomposeAgentAnswer = (message: ChatMessage) => {
    const stream = message.agentEventStream as Array<{
      type?: string
      superseded?: boolean
      content?: string
    }> | undefined
    if (!stream) return ''
    let out = ''
    for (const e of stream) {
      if (e.type === 'answer' && !e.superseded && e.content) {
        out += e.content
      }
    }
    return out
  }

  const reconstructEventStreamFromSteps = (
    agentSteps: unknown[],
    messageContent: string,
    isCompleted = false,
    isFallback = false,
    agentDurationMs = 0,
  ) => {
    const events: ChatMessage[] = []

    if (agentSteps && Array.isArray(agentSteps) && agentSteps.length > 0) {
      agentSteps.forEach((rawStep) => {
        const step = rawStep as ChatMessage
        const stepTimestamp = step.timestamp ? new Date(String(step.timestamp)).getTime() : 0
        const toolCalls = step.tool_calls
        const hasToolCalls = toolCalls && Array.isArray(toolCalls) && toolCalls.length > 0

        const reasoningText =
          step.reasoning_content && String(step.reasoning_content).trim()
            ? String(step.reasoning_content)
            : ''
        if (reasoningText) {
          events.push({
            type: 'thinking',
            event_id: `step-${step.iteration}-thought`,
            content: reasoningText,
            done: true,
            thinking: false,
            timestamp: stepTimestamp || undefined,
            duration_ms: step.duration || undefined,
          })
        }
        const preambleText = step.thought && String(step.thought).trim() ? String(step.thought) : ''
        if (preambleText && hasToolCalls) {
          events.push({
            type: 'answer',
            event_id: `step-${step.iteration}-preamble`,
            content: preambleText,
            done: true,
            superseded: true,
            timestamp: stepTimestamp || undefined,
          })
        }

        if (toolCalls && Array.isArray(toolCalls)) {
          toolCalls.forEach((toolCall: ChatMessage) => {
            if (toolCall.name === 'final_answer') return
            const result = toolCall.result as ChatMessage | undefined
            const resultData = result?.data as ChatMessage | undefined
            events.push({
              type: 'tool_call',
              tool_call_id: toolCall.id,
              tool_name: toolCall.name,
              arguments: toolCall.args,
              pending: false,
              success: result?.success !== false,
              output: result?.output || '',
              error: result?.error || undefined,
              timestamp: stepTimestamp || undefined,
              duration: toolCall.duration,
              duration_ms: toolCall.duration,
              display_type: resultData?.display_type,
              tool_data: result?.data || tryParseJsonObject(result?.output),
            })
          })
        }
      })
    }

    if (agentDurationMs > 0) {
      events.push({
        type: 'agent_complete',
        total_duration_ms: agentDurationMs,
      })
    }

    if (messageContent && messageContent.trim()) {
      const answerEvent: ChatMessage = {
        type: 'answer',
        content: messageContent,
        done: true,
      }
      if (isFallback) answerEvent.is_fallback = true
      events.push(answerEvent)
    } else if (isCompleted) {
      events.push({
        type: 'stop',
        timestamp: Date.now(),
        reason: 'user_requested',
      })
    }

    return events
  }

  const handleMsgList = async (
    data: ChatMessage[],
    isScrollType = false,
    newScrollHeight?: number,
  ) => {
    const chatlist = [...data]
    const existingIds = new Set(messagesList.map((m) => m.id).filter(Boolean))
    const processed: ChatMessage[] = []

    for (const raw of chatlist) {
      const item = preserveIncompleteStreamReactive ? raw : { ...raw }
      if (item.id && existingIds.has(item.id)) continue
      if (item.id) existingIds.add(item.id)

      item.isAgentMode = false
      const willContinueStream = preserveIncompleteStreamReactive && !item.is_completed
      if (willContinueStream) {
        item.agentEventStream = item.agentEventStream || []
        item._eventMap = new Map()
        item._pendingToolCalls = new Map()
      } else {
        item.agent_steps = item.agent_steps ? markRaw(item.agent_steps as object) : item.agent_steps
        item.agentEventStream = markRaw((item.agentEventStream as unknown[]) || [])
        item._eventMap = markRaw(new Map())
        item._pendingToolCalls = markRaw(new Map())
      }

      // 历史消息已完整存储在数据库中，标记为已完成以跳过打字机动画
      // 注意：必须在 restoreQuickAnswerFlags 之前设置，否则 ensureRagPipelineHistoryStream 会因条件不满足而跳过
      if (item.role === 'assistant' && item.content && !item.is_completed) {
        item.is_completed = true
      }

      if (item.agent_steps && Array.isArray(item.agent_steps) && item.agent_steps.length > 0) {
        item.isAgentMode = true
        item.agentEventStream = markRaw(
          reconstructEventStreamFromSteps(
            item.agent_steps as unknown[],
            String(item.content || ''),
            Boolean(item.is_completed),
            Boolean(item.is_fallback),
            Number(item.agent_duration_ms) || 0,
          ),
        )
        item.hideContent = true
      }

      restoreQuickAnswerFlags(item)

      if (item.content) {
        const content = String(item.content)
        const thinkCloseTag = '</think>'
        if (!content.includes('<think>') && !content.includes(thinkCloseTag)) {
          item.thinkContent = ''
          item.showThink = false
          item.thinking = false
        } else if (content.includes(thinkCloseTag)) {
          item.showThink = true
          item.thinking = false
          const index = content.trim().lastIndexOf(thinkCloseTag)
          item.thinkContent = content.trim().substring(0, index).replace('<think>', '').trim()
          item.content = content.trim().substring(index + thinkCloseTag.length)
        } else if (content.includes('<think>')) {
          item.showThink = true
          item.thinking = true
          item.thinkContent = content.replace('<think>', '').trim()
          item.content = ''
        }
      }

      processed.push(item)
    }

    if (processed.length > 0) {
      if (isScrollType) {
        for (let i = processed.length - 1; i >= 0; i--) {
          messagesList.unshift(processed[i])
        }
      } else {
        messagesList.push(...processed)
      }
    }

    if (isFirstEnter?.value) {
      scrollToBottom(true)
    } else if (isScrollType && scrollContainer?.value && typeof newScrollHeight === 'number') {
      nextTick(() => {
        if (!scrollContainer.value) return
        const { scrollHeight } = scrollContainer.value
        scrollContainer.value.scrollTop = scrollHeight - newScrollHeight
      })
    }

    if (onAfterMsgList) {
      await onAfterMsgList()
    }
  }

  const updateAssistantSession = (payload: ChatMessage) => {
    // When the backend omits an id (non-agent knowledge-chat path),
    // undefined === undefined would wrongly match the just-pushed user
    // message, overwriting the user's question with the assistant answer.
    // Guard: only match by id when payload.id is truthy; otherwise fall back
    // to the trailing incomplete assistant row (or undefined → create new).
    const message = payload.id
      ? findLastMessage((item) => {
          if (item.request_id === payload.id) return true
          return item.id === payload.id
        })
      : getTrailingIncompleteAssistant()
    if (message) {
      if (payload.id && !message.request_id) message.request_id = payload.id
      message.content = payload.content
      message.thinking = payload.thinking
      message.thinkContent = payload.thinkContent
      message.showThink = payload.showThink
      if (!message.knowledge_references) {
        message.knowledge_references = payload.knowledge_references
      }
      if (payload.is_fallback) message.is_fallback = true
      if (payload.is_completed) message.is_completed = true
      // Clear pending placeholder flag when real content arrives
      if (message.isPendingPlaceholder) {
        message.isPendingPlaceholder = false
      }
      onMessageUpdated?.(message, payload)
    } else {
      const entry = { ...payload }
      if (entry.id && !entry.request_id) entry.request_id = entry.id
      messagesList.push(entry)
      onMessageCreated?.(entry)
      onMessageUpdated?.(entry, payload)
    }
    scrollToBottom()
  }

  const reportError = (errorMsg: string) => {
    if (onError) {
      onError(errorMsg)
    }
  }

  const handleAgentChunk = (data: ChatMessage) => {
    const dataId = data.id as string | undefined
    // Same undefined-id guard as the non-agent path: when dataId is absent,
    // don't match by id (would hit the user message); use the trailing
    // incomplete assistant row instead.
    let message = dataId
      ? findLastMessage(
          (item) => item.request_id === dataId || item.id === dataId,
        )
      : getTrailingIncompleteAssistant()
    let created = false

    if (!message) {
      const newMsg: ChatMessage = {
        id: dataId,
        request_id: dataId,
        role: 'assistant',
        content: '',
        isAgentMode: true,
        isRagMode: !isAgentStreamSession(),
        agentEventStream: [],
        _eventMap: new Map(),
        knowledge_references: [],
      }
      messagesList.push(newMsg)
      onMessageCreated?.(newMsg)
      loading.value = false
      scrollToBottom(true)
      message = newMsg
      created = true
    } else {
      onAgentChunkBound?.(message, false)
    }

    if (created) {
      onAgentChunkBound?.(message, true)
    }

    ensureAgentMessageShell(message, dataId)

    if (
      loading.value &&
      (data.response_type === 'thinking' ||
        data.response_type === 'answer' ||
        data.response_type === 'tool_call' ||
        data.response_type === 'tool_approval_required')
    ) {
      log('[Agent Chunk] Closing loading for continued stream')
      loading.value = false
    }

    const responseType = data.response_type as string
    const dataPayload = data.data as ChatMessage | undefined

    switch (responseType) {
      case 'state': {
        // 后端状态机事件（thinking/searching/generating/cancelled）：
        // 与后端 state 事件一一对应，同轮只保留最新状态（替换旧的），
        // 终态标记 pending=false，供 AgentStreamDisplay 实时渲染"正在思考/调用工具/生成回答"
        const newState = data.state as string | undefined
        if (!newState) break
        if (!message.agentEventStream) message.agentEventStream = []
        const stream = message.agentEventStream as ChatMessage[]
        for (let i = stream.length - 1; i >= 0; i--) {
          if (stream[i].type === 'state') stream.splice(i, 1)
        }
        stream.push({
          type: 'state',
          state: newState,
          pending: !['completed', 'cancelled', 'failed'].includes(newState),
          timestamp: Date.now(),
        })
        break
      }
      case 'thinking': {
        const eventId = dataPayload?.event_id as string | undefined
        log('[Thinking Event]', {
          event_id: eventId,
          done: data.done,
          content_length: (data.content as string | undefined)?.length || 0,
        })
        if (!message.agentEventStream) message.agentEventStream = []
        if (!message._eventMap) message._eventMap = new Map()
        const eventMap = message._eventMap as Map<string, ChatMessage>
        const stream = message.agentEventStream as ChatMessage[]

        if (!data.done) {
          let thinkingEvent = eventMap.get(eventId || '')
          if (!thinkingEvent) {
            log('[Thinking] Creating new thinking event, event_id:', eventId)
            thinkingEvent = {
              type: 'thinking',
              event_id: eventId,
              content: '',
              done: false,
              startTime: Date.now(),
              thinking: true,
            }
            stream.push(thinkingEvent)
            if (eventId) eventMap.set(eventId, thinkingEvent)
          }
          if (data.content) {
            thinkingEvent.content = String(thinkingEvent.content || '') + String(data.content)
            log('[Thinking] Event', eventId, 'accumulated:', String(thinkingEvent.content).length, 'chars')
          }
        } else {
          const thinkingEvent = eventMap.get(eventId || '')
          if (thinkingEvent) {
            thinkingEvent.done = true
            thinkingEvent.thinking = false
            thinkingEvent.duration_ms =
              dataPayload?.duration_ms || Date.now() - Number(thinkingEvent.startTime || Date.now())
            thinkingEvent.completed_at = dataPayload?.completed_at || Date.now()
            log('[Thinking] Event completed, duration:', thinkingEvent.duration_ms, 'ms')
          } else {
            console.warn('[Thinking] Received done for unknown event_id:', eventId)
          }
        }
        break
      }
      case 'tool_approval_required': {
        if (!message.agentEventStream) message.agentEventStream = []
        const d = dataPayload || {}
        ;(message.agentEventStream as ChatMessage[]).push({
          type: 'tool_approval_required',
          pending_id: d.pending_id,
          service_name: d.service_name,
          mcp_tool_name: d.mcp_tool_name,
          description: d.description,
          args_json: d.args_json,
          timeout_seconds: d.timeout_seconds,
          requested_at: d.requested_at,
          tool_call_id: d.tool_call_id,
          resolved: false,
        })
        break
      }
      case 'tool_approval_resolved': {
        const d = dataPayload || {}
        const pid = d.pending_id
        const ev = (message.agentEventStream as ChatMessage[] | undefined)?.find(
          (e) => e.type === 'tool_approval_required' && e.pending_id === pid,
        )
        if (ev) {
          ev.resolved = true
          ev.approved = d.approved
          ev.resolve_reason = d.reason
          ev.timed_out = d.timed_out
          ev.canceled = d.canceled
        }
        break
      }
      case 'mcp_oauth_required': {
        if (!message.agentEventStream) message.agentEventStream = []
        const d = dataPayload || {}
        ;(message.agentEventStream as ChatMessage[]).push({
          type: 'mcp_oauth_required',
          pending_id: d.pending_id,
          service_id: d.service_id,
          service_name: d.service_name,
          mcp_tool_name: d.mcp_tool_name,
          timeout_seconds: d.timeout_seconds,
          requested_at: d.requested_at,
          tool_call_id: d.tool_call_id,
          resolved: false,
        })
        break
      }
      case 'mcp_oauth_resolved': {
        const d = dataPayload || {}
        const pid = d.pending_id
        const sid = d.service_id
        const list = message.agentEventStream as ChatMessage[] | undefined
        // Resolve the matching card; also clear any other still-pending cards
        // for the same service (parallel tool calls dedup to a single auth).
        list?.forEach((e) => {
          if (e.type !== 'mcp_oauth_required' || e.resolved) return
          if (e.pending_id === pid || (sid && e.service_id === sid && d.authorized)) {
            e.resolved = true
            e.authorized = d.authorized
            e.resolve_reason = d.reason
            e.timed_out = d.timed_out
            e.canceled = d.canceled
          }
        })
        break
      }
      case 'tool_call': {
        if (dataPayload?.tool_name === 'final_answer') break
        if (message.agentEventStream) {
          let retracted = false
          for (const ev of message.agentEventStream as ChatMessage[]) {
            if (ev.type === 'answer' && !ev.superseded && ev.content && String(ev.content).trim()) {
              ev.superseded = true
              ev.done = true
              retracted = true
            }
          }
          if (retracted) {
            message.content = recomposeAgentAnswer(message)
            fullContent.value = String(message.content || '')
          }
        }
        if (dataPayload && (dataPayload.tool_name || dataPayload.tool_call_id)) {
          if (!message.agentEventStream) message.agentEventStream = []
          if (!message._pendingToolCalls) message._pendingToolCalls = new Map()
          const pending = message._pendingToolCalls as Map<string, ChatMessage>
          const stream = message.agentEventStream as ChatMessage[]
          const incomingToolName = dataPayload.tool_name as string | undefined
          const incomingArguments = dataPayload.arguments
          const toolCallId =
            (dataPayload.tool_call_id as string) ||
            (incomingToolName ? `${incomingToolName}_${Date.now()}` : null)
          if (!toolCallId) {
            console.warn('[Tool Call] Received event without identifiable tool_call_id:', dataPayload)
            break
          }

          log('[Tool Call]', {
            tool_call_id: toolCallId,
            tool_name: incomingToolName,
            has_arguments: Boolean(incomingArguments),
          })

          let toolCallEvent = pending.get(toolCallId)
          if (!toolCallEvent) {
            toolCallEvent = stream.find(
              (event) => event.type === 'tool_call' && event.tool_call_id === toolCallId,
            )
          }
          if (toolCallEvent) {
            if (incomingToolName) toolCallEvent.tool_name = incomingToolName
            if (incomingArguments) toolCallEvent.arguments = incomingArguments
            toolCallEvent.pending = true
            if (!toolCallEvent.timestamp) toolCallEvent.timestamp = Date.now()
            pending.set(toolCallId, toolCallEvent)
          } else {
            const newToolCallEvent = {
              type: 'tool_call',
              tool_call_id: toolCallId,
              tool_name: incomingToolName,
              arguments: incomingArguments,
              timestamp: Date.now(),
              pending: true,
            }
            stream.push(newToolCallEvent)
            pending.set(toolCallId, newToolCallEvent)
          }
        }
        break
      }
      case 'agent_step': {
        // 处理后端实时发送的步骤事件（query_understand, vector_search 等）。
        // 区分两种形态：声明（有 tool_args / 无 tool_result）→ 创建/复用 pending=true
        // 的"正在调用"卡片；结果（有 tool_result）→ 回填同名/同 id 卡片，不再重复 push
        if (dataPayload) {
          const toolCallId = dataPayload.tool_call_id as string | undefined
          const toolName = dataPayload.tool_name as string | undefined
          const toolResult = dataPayload.tool_result as ChatMessage | undefined
          const hasResult = !!toolResult && typeof toolResult === 'object'
          const duration = dataPayload.duration as number | undefined

          log('[Agent Step]', {
            tool_call_id: toolCallId,
            tool_name: toolName,
            has_result: hasResult,
            duration,
          })

          if (!message.agentEventStream) message.agentEventStream = []
          if (!message._pendingToolCalls) message._pendingToolCalls = new Map()
          const stream = message.agentEventStream as ChatMessage[]
          const pending = message._pendingToolCalls as Map<string, ChatMessage>

          // ---- 工具声明（无 tool_result）：同步"正在调用 xxx"状态 ----
          if (!hasResult) {
            const key = toolCallId || toolName
            if (!key) break
            let stepEvent = pending.get(key)
            if (!stepEvent) {
              stepEvent = stream.find(
                (e) => e.type === 'tool_call' && e.tool_call_id === key,
              )
            }
            if (!stepEvent) {
              stepEvent = {
                type: 'tool_call',
                tool_call_id: key,
                tool_name: toolName,
                timestamp: Date.now(),
                pending: true,
              }
              stream.push(stepEvent)
            } else {
              if (toolName) stepEvent.tool_name = toolName
              stepEvent.pending = true
              if (!stepEvent.timestamp) stepEvent.timestamp = Date.now()
            }
            // 参数（Agent 模式为截断的 JSON 字符串，解析失败保留原文）
            if (dataPayload.tool_args) {
              try {
                stepEvent.arguments = JSON.parse(String(dataPayload.tool_args))
              } catch {
                stepEvent.arguments = dataPayload.tool_args
              }
            }
            pending.set(key, stepEvent)
            break
          }

          // ---- 工具结果（有 tool_result）：回填进行中卡片 ----
          const success = toolResult.success !== false
          const toolOutput =
            toolResult.data !== undefined
              ? JSON.stringify(toolResult.data)
              : (toolResult.output as string | undefined)
          const parsedToolData = tryParseJsonObject(toolOutput)

          let stepEvent: ChatMessage | undefined
          if (toolCallId) {
            stepEvent =
              pending.get(toolCallId) ||
              stream.find((e) => e.type === 'tool_call' && e.tool_call_id === toolCallId)
          }
          // Agent 模式声明/结果均无 tool_call_id：按工具名匹配最早的同名进行中卡片
          if (!stepEvent && toolName) {
            stepEvent = stream.find(
              (e) => e.type === 'tool_call' && e.pending && e.tool_name === toolName,
            )
          }
          if (stepEvent) {
            stepEvent.pending = false
            stepEvent.success = success
            if (toolOutput !== undefined) stepEvent.output = toolOutput
            stepEvent.tool_data =
              toolResult.data !== undefined ? toolResult.data : parsedToolData || undefined
            stepEvent.duration = duration
            stepEvent.duration_ms = duration
            if (stepEvent.tool_call_id) {
              pending.delete(String(stepEvent.tool_call_id))
            } else {
              Array.from(pending.keys()).forEach((k) => {
                if (pending.get(k) === stepEvent) pending.delete(k)
              })
            }
          } else {
            // 兜底：无进行中卡片（如流中断重连），直接创建已完成卡片
            stream.push({
              type: 'tool_call',
              tool_call_id: toolCallId || `step_${Date.now()}`,
              tool_name: toolName,
              pending: false,
              success,
              duration,
              duration_ms: duration,
              output: toolOutput || undefined,
              tool_data: toolResult.data !== undefined ? toolResult.data : parsedToolData || undefined,
              timestamp: Date.now(),
            })
          }
        }
        break
      }
      case 'tool_result':
      case 'error': {
        if (dataPayload) {
          const toolCallId = dataPayload.tool_call_id as string | undefined
          const toolName = dataPayload.tool_name as string | undefined
          const success = responseType !== 'error' && dataPayload.success !== false
          log('[Tool Result]', {
            tool_call_id: toolCallId,
            tool_name: toolName,
            success,
          })
          let toolCallEvent: ChatMessage | undefined
          const pending = message._pendingToolCalls as Map<string, ChatMessage> | undefined
          if (pending) {
            if (toolCallId && pending.has(toolCallId)) {
              toolCallEvent = pending.get(toolCallId)
              pending.delete(toolCallId)
            } else {
              Array.from(pending.entries()).some(([key, value]) => {
                if (value.tool_name === toolName) {
                  toolCallEvent = value
                  pending.delete(key)
                  return true
                }
                return false
              })
            }
          }
          if (toolCallEvent) {
            toolCallEvent.pending = false
            toolCallEvent.success = success
            toolCallEvent.output = success
              ? dataPayload.output || data.content
              : dataPayload.error || data.content
            toolCallEvent.error = !success ? dataPayload.error || data.content : undefined
            const duration =
              dataPayload.duration_ms !== undefined ? dataPayload.duration_ms : dataPayload.duration
            toolCallEvent.duration = duration
            toolCallEvent.duration_ms = duration
            toolCallEvent.display_type = dataPayload.display_type
            toolCallEvent.tool_data = dataPayload
            log('[Tool Result] Updated event in stream')
          } else {
            console.warn('[Tool Result] No pending tool call found for', toolCallId || toolName)
          }
          if (responseType === 'error' && !toolName) {
            const errorMsg = String(data.content || t('chat.processError'))
            // 用户已主动停止该消息（markAssistantStopped 同步标记）：停止导致的
            // 取消错误（context canceled）不弹窗，静默收尾
            if (isMessageStopped(message)) break
            message.content = errorMsg
            message.is_completed = true
            isReplying.value = false
            loading.value = false
            fullContent.value = ''
            currentAssistantMessageId.value = ''
            reportError(errorMsg)
            console.error('[Chat Error]', errorMsg)
          }
        } else if (responseType === 'error') {
          const errorMsg = String(data.content || t('chat.processError'))
          // 用户已主动停止该消息：停止导致的取消错误不弹窗，静默收尾
          if (isMessageStopped(message)) break
          message.content = errorMsg
          message.is_completed = true
          isReplying.value = false
          loading.value = false
          fullContent.value = ''
          currentAssistantMessageId.value = ''
          reportError(errorMsg)
          console.error('[Chat Error]', errorMsg)
        }
        break
      }
      case 'answer': {
        message.thinking = false
        const eventId = dataPayload?.event_id as string | undefined
        if (!message.agentEventStream) message.agentEventStream = []
        if (!message._eventMap) message._eventMap = new Map()
        const eventMap = message._eventMap as Map<string, ChatMessage>
        const stream = message.agentEventStream as ChatMessage[]

        let answerEvent = eventId
          ? eventMap.get(eventId)
          : stream.find((e) => e.type === 'answer' && !e.event_id)
        if (!answerEvent) {
          answerEvent = { type: 'answer', event_id: eventId, content: '', done: false }
          stream.push(answerEvent)
          if (eventId) eventMap.set(eventId, answerEvent)
        }
        if (!answerEvent.content && message.content && String(message.content).trim()) {
          answerEvent.content = message.content
        }
        if (data.content) {
          answerEvent.content = String(answerEvent.content || '') + String(data.content)
          message.content = recomposeAgentAnswer(message)
          fullContent.value = String(message.content || '')
        }
        if (dataPayload?.is_fallback) {
          answerEvent.is_fallback = true
          message.is_fallback = true
        }
        if (data.done && !answerEvent.done) {
          answerEvent.done = true
          onAgentAnswerDone?.(message)
          loading.value = false
          isReplying.value = false
          fullContent.value = ''
          currentAssistantMessageId.value = ''
        }
        break
      }
      case 'complete': {
        log('[Agent] Complete event received')
        loading.value = false
        isReplying.value = false
        message.is_completed = true
        // 后端 complete 事件携带真实助手消息 DB ID，回填供「继续/重新生成」定位
        if (data.assistant_message_id) {
          message.id = String(data.assistant_message_id)
          if (!message.request_id) message.request_id = message.id
        }
        onReplyComplete?.(String(message.content || ''))
        onTurnComplete?.(message)
        fullContent.value = ''
        currentAssistantMessageId.value = ''
        if (message.agentEventStream) {
          // 后端在流式回答时不会给 answer 事件发送 done=true，
          // complete 到达时统一将尚未标记的 answer 事件收尾，
          // 否则 AgentStreamDisplay 的工具栏（复制、添加到知识库）因 event.done=false 而隐藏。
          const stream = message.agentEventStream as ChatMessage[]
          for (const ev of stream) {
            if (ev.type === 'answer' && !ev.done && !ev.superseded) {
              ev.done = true
            }
            // 状态机事件收尾：结束"进行中"展示
            if (ev.type === 'state') {
              ev.pending = false
            }
          }
          stream.push({
            type: 'agent_complete',
            total_duration_ms: dataPayload?.total_duration_ms || 0,
            total_steps: dataPayload?.total_steps || 0,
          })
        }
        break
      }
      case 'stop': {
        log('[Agent] Stop event received')
        if (!message.agentEventStream) message.agentEventStream = []
        // 与 complete 同理：将尚未收尾的 answer 事件标记为 done，
        // 避免用户手动停止后工具栏按钮丢失。
        const stopStream = message.agentEventStream as ChatMessage[]
        for (const ev of stopStream) {
          if (ev.type === 'answer' && !ev.done && !ev.superseded) {
            ev.done = true
          }
          // 未收到结果的进行中步骤标记为已取消（与 markAssistantStopped 行为一致）
          if (ev.type === 'tool_call' && ev.pending) {
            ev.pending = false
            ev.canceled = true
          }
          // 状态机事件收尾：结束"进行中"展示
          if (ev.type === 'state') {
            ev.pending = false
          }
        }
        stopStream.push({
          type: 'stop',
          timestamp: Date.now(),
          reason: dataPayload?.reason || 'user_requested',
        })
        message.is_completed = true
        loading.value = false
        isReplying.value = false
        fullContent.value = ''
        currentAssistantMessageId.value = ''
        break
      }
    }

    scrollToBottom()
  }

  const processStreamChunk = (data: ChatMessage) => {
    log('[Agent Event Received]', {
      response_type: data.response_type,
      id: data.id,
      done: data.done,
      content_length: (data.content as string | undefined)?.length || 0,
      content_preview: data.content ? String(data.content).substring(0, 50) : '',
      data: data.data,
      session_id: data.session_id,
      assistant_message_id: data.assistant_message_id,
    })

    if (data.response_type === 'assistant_message_id') {
      // 停止收尾时后端补发的真实助手消息 DB ID：回填到当前消息，供「继续/重新生成」定位。
      // 注意：停止按钮触发时 markInFlightAssistantStopped 已把消息标记 is_completed=true，
      // resolveActiveAssistantMessage 只会匹配到未完成消息，故需回退到「最后一条 assistant」。
      const msgId = data.assistant_message_id as string | undefined
      if (msgId) {
        let msg = resolveActiveAssistantMessage(data)
        if (!msg) {
          msg = findLastMessage((item) => item.role === 'assistant')
        }
        if (msg) {
          msg.id = msgId
          if (!msg.request_id) msg.request_id = msgId
        }
        currentAssistantMessageId.value = msgId
      }
      return
    }

    if (data.response_type === 'agent_query') {
      if (data.id) {
        const earlyMsg = getTrailingIncompleteAssistant()
        if (earlyMsg) earlyMsg.request_id = data.id
      }
      if (data.assistant_message_id) {
        currentAssistantMessageId.value = data.assistant_message_id as string
        log('[Agent Query] Saved assistant message ID:', data.assistant_message_id)
      }
      log('[Agent Query Event]', {
        session_id: data.session_id || (data.data as ChatMessage | undefined)?.session_id,
        assistant_message_id: data.assistant_message_id,
        query: (data.data as ChatMessage | undefined)?.query,
        request_id: (data.data as ChatMessage | undefined)?.request_id,
      })

      // Check for existing placeholder message first
      const placeholderIdx = messagesList.findIndex(
        (m) => m.role === 'assistant' && m.isPendingPlaceholder,
      )
      
      let existingMessage = findLastMessage(
        (item) => item.id === data.id || item.request_id === data.id,
      )
      
      // If we have a placeholder and no matching message, use the placeholder
      if (!existingMessage && placeholderIdx !== -1) {
        existingMessage = messagesList[placeholderIdx] as ChatMessage
        const assistantId = data.assistant_message_id as string | undefined
        existingMessage.id = assistantId || data.id
        existingMessage.request_id = data.id
        existingMessage.isPendingPlaceholder = false
        existingMessage.isRagMode = !isAgentStreamSession() // Update to actual mode
        ensureAgentMessageShell(existingMessage, data.id as string | undefined)
        log('[Agent Query] Replaced placeholder message with real stream')
      } else if (!existingMessage) {
        const assistantId = data.assistant_message_id as string | undefined
        existingMessage = {
          id: assistantId || data.id,
          request_id: data.id,
          role: 'assistant',
          content: '',
          isAgentMode: true,
          isRagMode: !isAgentStreamSession(),
          is_completed: false,
          agentEventStream: [],
          _eventMap: new Map(),
          _pendingToolCalls: new Map(),
          knowledge_references: [],
        }
        messagesList.push(existingMessage)
        onMessageCreated?.(existingMessage)
        loading.value = false
        scrollToBottom(true)
        log('[Agent Query] Created agent placeholder message')
      } else {
        ensureAgentMessageShell(existingMessage, data.id as string | undefined)
        log('[Agent Query] Continuing stream for existing message')
      }
      onAgentQuery?.(data, existingMessage, !existingMessage || existingMessage.isPendingPlaceholder === false)
      return
    }

    const isAgentOnlyResponse =
      data.response_type === 'thinking' ||
      data.response_type === 'tool_call' ||
      data.response_type === 'tool_result' ||
      data.response_type === 'reflection' ||
      data.response_type === 'agent_step'

    const lastMessage = messagesList[messagesList.length - 1]
    const isCurrentlyAgentMode = lastMessage?.isAgentMode === true
    const targetsActiveAgentRequest =
      isAgentStreamSession() &&
      !!data.id &&
      (data.id === currentAssistantMessageId.value ||
        lastMessage?.request_id === data.id ||
        lastMessage?.id === data.id)
    const isAgentAnswerChunk =
      data.response_type === 'answer' && (isAgentStreamSession() || targetsActiveAgentRequest)
    const isAgentCompleteChunk =
      data.response_type === 'complete' && (isAgentStreamSession() || targetsActiveAgentRequest)

    const shouldHandleAsAgent =
      isAgentOnlyResponse ||
      isCurrentlyAgentMode ||
      isAgentAnswerChunk ||
      isAgentCompleteChunk

    if (data.response_type === 'references') {
      applyKnowledgeReferences(data)
      scrollToBottom()
      return
    }

    if (shouldHandleAsAgent) {
      handleAgentChunk(data)
      if (data.response_type === 'stop') {
        log('[Stop Event] Generation stopped')
        const stoppedMessage = resolveActiveAssistantMessage(data)
        if (stoppedMessage) markAssistantStopped(stoppedMessage)
        loading.value = false
        isReplying.value = false
        currentAssistantMessageId.value = ''
      }
      return
    }

    if (data.response_type === 'stop') {
      log('[Stop Event] Non-agent generation stopped')
      const stoppedMessage = data.id
        ? findLastMessage((item) => {
            if (item.request_id === data.id) return true
            return item.id === data.id
          })
        : getTrailingIncompleteAssistant()
      if (stoppedMessage) stoppedMessage.is_completed = true
      loading.value = false
      isReplying.value = false
      fullContent.value = ''
      currentAssistantMessageId.value = ''
      return
    }

    // Guard against undefined-id matching: the knowledge-chat backend sends
    // answer/complete events WITHOUT an id, so data.id is undefined. Without
    // this guard, undefined === undefined would match the user message that
    // was just pushed (also without an id), causing the assistant answer to
    // overwrite the user's question. When id is absent, look for the trailing
    // incomplete assistant message instead.
    const existingMessage = data.id
      ? findLastMessage((item) => {
          if (item.request_id === data.id) return true
          return item.id === data.id
        })
      : getTrailingIncompleteAssistant()
    if (existingMessage?.is_completed && data.done && !data.content) {
      log('[Non-Agent] Ignoring duplicate completion event for completed message')
      return
    }

    fullContent.value += (data.content as string) || ''
    const obj: ChatMessage = {
      ...data,
      content: '',
      role: 'assistant',
      showThink: false,
      is_completed: false,
    }

    if ((data.data as ChatMessage | undefined)?.is_fallback) obj.is_fallback = true

    const thinkCloseTag = '</think>'
    if (fullContent.value.includes('<think>') && !fullContent.value.includes(thinkCloseTag)) {
      obj.thinking = true
      obj.showThink = true
      obj.content = ''
      obj.thinkContent = fullContent.value.replace('<think>', '').trim()
    } else if (fullContent.value.includes('<think>') && fullContent.value.includes(thinkCloseTag)) {
      obj.thinking = false
      obj.showThink = true
      const index = fullContent.value.lastIndexOf(thinkCloseTag)
      obj.thinkContent = fullContent.value.substring(0, index).replace('<think>', '').trim()
      obj.content = fullContent.value.substring(index + thinkCloseTag.length).trim()
    } else {
      obj.content = fullContent.value
    }

    if (!existingMessage) loading.value = false

    if (data.done) {
      obj.is_completed = true
      onReplyComplete?.(String(obj.content || ''))
      isReplying.value = false
      fullContent.value = ''
      currentAssistantMessageId.value = ''
    }
    updateAssistantSession(obj)
    if (data.done) {
      const completed = resolveActiveAssistantMessage(data) || obj
      onTurnComplete?.(completed)
    }
  }

  return {
    findLastMessage,
    shouldRenderAssistantMessage,
    shouldShowGlobalTypingIndicator,
    handleMsgList,
    processStreamChunk,
    prepareForNewOutgoingMessage,
    createPendingAssistantMessage,
    removePendingPlaceholder,
    updateKnowledgeSearchStep,
    markInFlightAssistantStopped,
  }
}
