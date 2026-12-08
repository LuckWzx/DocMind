package chat

import (
	"docmind/internal/middleware"

	"github.com/gin-gonic/gin"
)

// RegisterRoutes 注册会话与对话路由
func (ctrl *Controller) RegisterRoutes(r *gin.RouterGroup) {
	group := r.Group("/")
	group.Use(middleware.Auth())
	{
		// 会话 CRUD
		group.POST("sessions", ctrl.CreateSession)
		group.GET("sessions", ctrl.ListSessions)
		group.DELETE("sessions/batch", ctrl.BatchDeleteSessions)

		// 单个会话操作
		group.GET("sessions/:id", ctrl.GetSession)
		group.PUT("sessions/:id", ctrl.UpdateSession)
		group.DELETE("sessions/:id", ctrl.DeleteSession)
		group.POST("sessions/:id/pin", ctrl.PinSession)
		group.DELETE("sessions/:id/pin", ctrl.UnpinSession)
		group.POST("sessions/:id/stop", ctrl.StopSession)
		group.DELETE("sessions/:id/messages", ctrl.ClearSessionMessages)
		group.POST("sessions/:id/generate_title", ctrl.GenerateTitle)
		// 危险工具人工审批裁决（HITL）：approve/reject 续跑暂停中的 Agent 流
		group.POST("sessions/:id/tool-approvals/:pendingId", ctrl.ResolveToolApproval)

		// 短期记忆：上下文状态查询 + 手动压缩
		group.GET("sessions/:id/memory/status", ctrl.GetMemoryStatus)
		group.POST("sessions/:id/memory/compress", ctrl.CompressMemory)

		// 消息历史
		group.GET("messages/:session_id/load", ctrl.LoadMessages)
		// 中断回复：继续生成（续写被停止的助手消息）与重新生成（重跑该提问）
		group.POST("messages/:id/continue", ctrl.ContinueMessage)
		group.POST("messages/:id/regenerate", ctrl.RegenerateMessage)

		// 对话（SSE 流式）
		// 幂等中间件：同一 X-Request-ID 在 TTL 内重复提交返回 409，防止重试导致 LLM 双倍调用
		group.POST("knowledge-chat/:session_id", middleware.Idempotency(ctrl.redis, ctrl.sseCfg.IdempotencyTTL), ctrl.KnowledgeChat)
		group.POST("agent-chat/:session_id", ctrl.AgentChat)
	}
}
