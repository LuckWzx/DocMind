package repository

import (
	"docmind/internal/model/entity"
	"time"
)

// SessionRepository 会话仓储接口
type SessionRepository interface {
	Create(session *entity.Session) error
	Update(session *entity.Session) error
	Delete(id uint) error
	FindByID(id uint) (*entity.Session, error)
	ListByUser(userID uint, source string, page, pageSize int) ([]*entity.Session, int64, error)
	UpdatePin(id uint, pinned bool) error
	// UpdateModeState 更新会话的对话模式状态（AgentID/AgentEnabled/LastRequestState 快照），
	// 部分更新不触碰其他字段；agentID 为空时保留原值（请求未携带智能体时不清空绑定）
	UpdateModeState(id uint, agentID string, enabled bool, state *entity.SessionLastRequestState) error
	IncrementMessageCount(id uint) error
	UpdateLastMessage(id uint, preview string) error
	// TouchAfterMessage 合并 message_count+1 与 last_message 更新为单条 UPDATE
	TouchAfterMessage(id uint, preview string) error
	CountBySession(sessionID uint) (int64, error)
	// ListOwnedIDs 返回属于该用户的会话 ID（ids 非空时过滤归属，用于越权校验）
	ListOwnedIDs(userID uint, ids []uint) ([]uint, error)
	// DeleteByIDs 批量删除会话
	DeleteByIDs(ids []uint) error
}

// MessageRepository 消息仓储接口
type MessageRepository interface {
	Create(message *entity.Message) error
	BatchCreate(messages []*entity.Message) error
	FindByID(id uint) (*entity.Message, error)
	// Update 更新消息（续写/回填 checkpoint 等场景的部分字段更新）
	Update(message *entity.Message) error
	ListBySession(sessionID uint, limit int, beforeTime *time.Time) ([]*entity.Message, error)
	// ListAfterID 加载 ID 大于 afterID 的消息（增量加载：短期记忆压缩边界之后的消息）
	ListAfterID(sessionID uint, afterID uint, limit int) ([]*entity.Message, error)
	DeleteBySession(sessionID uint) error
	// DeleteBySessionIDs 批量删除多个会话的消息
	DeleteBySessionIDs(sessionIDs []uint) error
	CountBySession(sessionID uint) (int64, error)
	// CountUserTurnsBySession 统计会话中的对话轮数（user 角色消息数，短期记忆状态展示用）
	CountUserTurnsBySession(sessionID uint) (int64, error)
}
