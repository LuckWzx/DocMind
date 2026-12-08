package checkpoint

import (
	"context"
	"time"

	"docmind/pkg/database"

	"github.com/cloudwego/eino/adk"
	"github.com/redis/go-redis/v9"
)

// defaultCheckPointTTL 断点在 Redis 中的默认存活时长（防泄漏，超时自动清理）
const defaultCheckPointTTL = 30 * time.Minute

// RedisCheckPointStore 实现 adk.CheckPointStore：用 Redis 持久化 Eino 断点。
// 断点值是 Eino 内部 gob 编码的字节序列，本存储只做透传，不做反序列化。
type RedisCheckPointStore struct {
	client *redis.Client
	prefix string
	ttl    time.Duration
}

// NewRedisCheckPointStore 构造 Redis 断点存储。
// Redis 未初始化时返回 nil（Eino 检测到 nil store 会自动退化为无断点运行，
// 仅失去中断续跑能力，核心对话不受影响）。
func NewRedisCheckPointStore() adk.CheckPointStore {
	client := database.GetRedisOrNil()
	if client == nil {
		return nil
	}
	return &RedisCheckPointStore{
		client: client,
		prefix: "docmind:ckpt:",
		ttl:    defaultCheckPointTTL,
	}
}

// Get 读取断点；未命中返回 (nil, false, nil)，与 Eino 契约一致（不视为错误）。
func (s *RedisCheckPointStore) Get(ctx context.Context, checkPointID string) ([]byte, bool, error) {
	b, err := s.client.Get(ctx, s.prefix+checkPointID).Bytes()
	if err == redis.Nil {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	return b, true, nil
}

// Set 写入断点，带 TTL。
func (s *RedisCheckPointStore) Set(ctx context.Context, checkPointID string, checkPoint []byte) error {
	return s.client.Set(ctx, s.prefix+checkPointID, checkPoint, s.ttl).Err()
}

var _ adk.CheckPointStore = (*RedisCheckPointStore)(nil)
