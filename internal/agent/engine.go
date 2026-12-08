package agent

import (
	"context"
	"fmt"
	"strings"

	"github.com/cloudwego/eino/adk"
	"github.com/cloudwego/eino/schema"
)

// AgentEngine Agent 引擎接口
type AgentEngine interface {
	// Run 启动一次 Agent 运行，返回统一事件流（SSE 层直接消费）
	Run(ctx context.Context, req *RunRequest) (*EventStream, error)
	// RunSync 同步运行，返回最终完整回答（IM 等非流式场景）
	RunSync(ctx context.Context, req *RunRequest) (string, error)
}

// Engine ADK ChatModelAgent 的轻量封装（规划 3.2.1）
type Engine struct {
	agent           adk.Agent
	runner          *adk.Runner
	enableStreaming bool
	store           adk.CheckPointStore
	// runCtx 保存本次运行的上下文，供中断后续跑（ResumeIterator）复用，保证取消语义一致
	runCtx context.Context
}

// NewEngine 创建引擎实例。store 为断点存储（可为 nil，此时 Eino 自动退化为无断点运行）。
func NewEngine(agent adk.Agent, enableStreaming bool, store adk.CheckPointStore) *Engine {
	return &Engine{
		agent: agent,
		runner: adk.NewRunner(context.Background(), adk.RunnerConfig{
			Agent:           agent,
			EnableStreaming: enableStreaming,
			CheckPointStore: store,
		}),
		enableStreaming: enableStreaming,
		store:           store,
	}
}

// GenCheckPointID 生成断点 ID（稳定、可跨请求重建，供中断恢复/继续生成使用）。
// 以 userID:sessionID:userMsgID 三元组唯一标识一次用户提问对应的助手运行。
func GenCheckPointID(userID, sessionID, userMsgID uint) string {
	return fmt.Sprintf("docmind:cp:%d:%d:%d", userID, sessionID, userMsgID)
}

// Run 启动一次 Agent 运行，返回事件流
func (e *Engine) Run(ctx context.Context, req *RunRequest) (*EventStream, error) {
	if req == nil {
		return nil, fmt.Errorf("RunRequest 不能为空")
	}
	messages := req.Messages
	if len(messages) == 0 {
		// Messages 未显式传入：引擎自动组装（多轮对话加载历史 + 追加当前问题）
		if req.Question == "" {
			return nil, fmt.Errorf("RunRequest.Messages 与 Question 不能同时为空")
		}
		var history []*schema.Message
		if req.History != nil && req.Agent != nil &&
			req.Agent.Config.MultiTurnEnabled != nil && *req.Agent.Config.MultiTurnEnabled {
			historyTurns := req.Agent.Config.HistoryTurns
			if historyTurns <= 0 {
				historyTurns = 1
			}
			// 每轮 = 1 条用户消息 + 1 条助手消息，上限取最近 N 轮
			var err error
			history, err = req.History.LoadHistory(ctx, req.SessionID, historyTurns*2)
			if err != nil {
				return nil, fmt.Errorf("加载会话历史失败: %w", err)
			}
		}
		messages = append(history, &schema.Message{Role: schema.User, Content: req.Question})
	}
	// 记录运行上下文，供中断后续跑（ResumeIterator）复用
	e.runCtx = ctx
	// EnableStreaming 需在 AgentInput 显式开启（规划 3.2.7 ④）
	var opts []adk.AgentRunOption
	if req.CheckPointID != "" {
		opts = append(opts, adk.WithCheckPointID(req.CheckPointID))
	}
	iter := e.runner.Run(ctx, messages, opts...)
	stream := newEventStream(ctx, iter)
	// 绑定续跑函数（闭包捕获 engine + 本次 checkpointID），供 InterruptBroker.Resume 触发 resume
	stream.resumeFn = func(ctx context.Context, targets map[string]any) (*adk.AsyncIterator[*adk.AgentEvent], error) {
		return e.ResumeIterator(ctx, req.CheckPointID, targets)
	}
	return stream, nil
}

// ResumeIterator 从中断点恢复执行，返回新的 ADK 事件迭代器。
// targets 的 key 为 interruptID（event.Action.Interrupted.InterruptContexts[0].ID），
// value 为恢复数据（如 *ApprovalResult）。供 EventStream 在中断暂停后继续展开。
func (e *Engine) ResumeIterator(ctx context.Context, checkPointID string, targets map[string]any) (*adk.AsyncIterator[*adk.AgentEvent], error) {
	resumeCtx := e.runCtx
	if resumeCtx == nil {
		resumeCtx = ctx
	}
	return e.runner.ResumeWithParams(resumeCtx, checkPointID, &adk.ResumeParams{Targets: targets})
}

// RunSync 同步运行，拼接流式增量返回完整回答
func (e *Engine) RunSync(ctx context.Context, req *RunRequest) (string, error) {
	stream, err := e.Run(ctx, req)
	if err != nil {
		return "", err
	}
	var sb strings.Builder
	for {
		ev, ok := stream.Next()
		if !ok {
			break
		}
		switch ev.Type {
		case EventAnswer:
			sb.WriteString(ev.Content)
		case EventError:
			return sb.String(), fmt.Errorf("%s", ev.Content)
		}
	}
	return sb.String(), nil
}

var _ AgentEngine = (*Engine)(nil)
