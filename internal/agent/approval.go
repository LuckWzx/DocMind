package agent

import (
	"context"
	"fmt"
	"strings"

	"github.com/cloudwego/eino/adk"
	"github.com/cloudwego/eino/components/tool"
	"github.com/cloudwego/eino/schema"
)

// ApprovalInfo 中断时透传给前端的工具审批信息。
// 作为 StatefulInterrupt 的 info 参数，最终落在
// event.Action.Interrupted.InterruptContexts[0].Info（any，SSE 层 type assert 取回）。
type ApprovalInfo struct {
	ToolName        string `json:"tool_name"`
	ArgumentsInJSON string `json:"arguments_in_json"`
}

// ApprovalResult 用户审批结果。
// resume 时经 ResumeParams.Targets 注入，中间件用 GetResumeContext[*ApprovalResult] 读取。
type ApprovalResult struct {
	Approved     bool   `json:"approved"`
	Reason       string `json:"reason,omitempty"`
	ModifiedArgs string `json:"modified_args,omitempty"` // 批准时可选：用户编辑后的工具入参 JSON
}

// DangerPolicy 危险工具判定策略：仅危险/写类工具触发人工审批，读类默认放行。
type DangerPolicy struct {
	// names 精确危险工具名（如 python_exec）
	names map[string]struct{}
	// verbs 危险动词集合（工具名按下划线分段后逐段匹配，兼容 mcp_<service>_<tool> 命名）
	verbs map[string]struct{}
}

// dangerousVerbs 危险/写类动词（读类 read/get/list/search/query/retrieve/fetch/download 默认放行）。
// 保守策略：宁可多审，不可漏审。
var dangerousVerbs = []string{
	"write", "create", "update", "delete", "remove", "send", "exec", "run",
	"upload", "post", "put", "patch", "edit", "rename", "move", "truncate",
	"drop", "insert", "push", "commit", "merge", "grant", "revoke",
	"install", "uninstall", "start", "stop", "restart", "kill", "terminate",
	"publish", "deploy", "transfer",
}

// DefaultDangerPolicy 默认策略：python_exec 精确匹配 + 危险动词分段匹配。
func DefaultDangerPolicy() *DangerPolicy {
	verbs := make(map[string]struct{}, len(dangerousVerbs))
	for _, v := range dangerousVerbs {
		verbs[v] = struct{}{}
	}
	return &DangerPolicy{
		names: map[string]struct{}{"python_exec": {}},
		verbs: verbs,
	}
}

// IsDangerous 判断工具名是否危险（需人工审批）。
func (p *DangerPolicy) IsDangerous(name string) bool {
	if p == nil {
		return false
	}
	if _, ok := p.names[name]; ok {
		return true
	}
	for _, seg := range strings.Split(name, "_") {
		if _, ok := p.verbs[strings.ToLower(seg)]; ok {
			return true
		}
	}
	return false
}

// serviceOf 从工具名推导服务名（供审批卡片展示）：
// python_exec → "本地沙箱"；mcp_<service>_<tool> → <service>；其余 → 工具名本身。
func serviceOf(toolName string) string {
	switch {
	case toolName == "python_exec":
		return "本地沙箱"
	case strings.HasPrefix(toolName, "mcp_"):
		parts := strings.SplitN(toolName, "_", 3)
		if len(parts) >= 3 {
			return parts[1]
		}
		return toolName
	default:
		return toolName
	}
}

// ApprovalMiddleware 危险工具审批中间件（Eino HITL 两阶段：StatefulInterrupt → 续跑执行/拒绝）。
// 挂到 ChatModelAgentConfig.Handlers，拦截危险工具调用。
type ApprovalMiddleware struct {
	*adk.BaseChatModelAgentMiddleware
	danger *DangerPolicy
}

// NewApprovalMiddleware 构造审批中间件；danger 为 nil 时用 DefaultDangerPolicy。
func NewApprovalMiddleware(danger *DangerPolicy) *ApprovalMiddleware {
	if danger == nil {
		danger = DefaultDangerPolicy()
	}
	return &ApprovalMiddleware{
		BaseChatModelAgentMiddleware: &adk.BaseChatModelAgentMiddleware{},
		danger:                       danger,
	}
}

// WrapInvokableToolCall 包装同步工具：危险工具首调中断、续跑后按审批结果执行/拒绝/改参执行。
func (m *ApprovalMiddleware) WrapInvokableToolCall(_ context.Context, endpoint adk.InvokableToolCallEndpoint, tCtx *adk.ToolContext) (adk.InvokableToolCallEndpoint, error) {
	if !m.danger.IsDangerous(tCtx.Name) {
		return endpoint, nil
	}
	return func(ctx context.Context, argumentsInJSON string, opts ...tool.Option) (string, error) {
		wasInterrupted, hasState, storedArgs := tool.GetInterruptState[string](ctx)
		if !wasInterrupted || !hasState {
			// 首次调用：中断请求审批，原始入参作为 state 持久化
			return "", tool.StatefulInterrupt(ctx, &ApprovalInfo{ToolName: tCtx.Name, ArgumentsInJSON: argumentsInJSON}, argumentsInJSON)
		}
		isTarget, hasData, result := tool.GetResumeContext[*ApprovalResult](ctx)
		if !isTarget || !hasData {
			// 非本次恢复目标（兄弟中断被恢复）或缺少结果：重新中断保留状态，避免误放行
			return "", tool.StatefulInterrupt(ctx, &ApprovalInfo{ToolName: tCtx.Name, ArgumentsInJSON: storedArgs}, storedArgs)
		}
		if !result.Approved {
			reason := result.Reason
			if reason == "" {
				reason = "user rejected"
			}
			return fmt.Sprintf("工具 '%s' 已被用户拒绝：%s", tCtx.Name, reason), nil
		}
		args := storedArgs
		if result.ModifiedArgs != "" {
			args = result.ModifiedArgs
		}
		return endpoint(ctx, args, opts...)
	}, nil
}

// WrapStreamableToolCall 包装流式工具：逻辑与 Invokable 一致，避免流式危险工具绕过审批。
func (m *ApprovalMiddleware) WrapStreamableToolCall(_ context.Context, endpoint adk.StreamableToolCallEndpoint, tCtx *adk.ToolContext) (adk.StreamableToolCallEndpoint, error) {
	if !m.danger.IsDangerous(tCtx.Name) {
		return endpoint, nil
	}
	return func(ctx context.Context, argumentsInJSON string, opts ...tool.Option) (*schema.StreamReader[string], error) {
		wasInterrupted, hasState, storedArgs := tool.GetInterruptState[string](ctx)
		if !wasInterrupted || !hasState {
			return nil, tool.StatefulInterrupt(ctx, &ApprovalInfo{ToolName: tCtx.Name, ArgumentsInJSON: argumentsInJSON}, argumentsInJSON)
		}
		isTarget, hasData, result := tool.GetResumeContext[*ApprovalResult](ctx)
		if !isTarget || !hasData {
			return nil, tool.StatefulInterrupt(ctx, &ApprovalInfo{ToolName: tCtx.Name, ArgumentsInJSON: storedArgs}, storedArgs)
		}
		if !result.Approved {
			reason := result.Reason
			if reason == "" {
				reason = "user rejected"
			}
			return schema.StreamReaderFromArray([]string{fmt.Sprintf("工具 '%s' 已被用户拒绝：%s", tCtx.Name, reason)}), nil
		}
		args := storedArgs
		if result.ModifiedArgs != "" {
			args = result.ModifiedArgs
		}
		return endpoint(ctx, args, opts...)
	}, nil
}
