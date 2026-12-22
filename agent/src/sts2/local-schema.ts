/**
 * STS2 本地 SQLite 数据库 Schema 与归属局号查询。
 * 由本地账本与 Neighbor 迁移脚本共用，避免建表语句重复定义。
 */
import { createRequire } from 'node:module';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

const require = createRequire(import.meta.url);

/** 打开本地 SQLite 数据库；通过 createRequire 加载内置 node:sqlite 以兼容 Vite 5 / Vitest 解析。 */
export function openSqliteDatabase(dbPath: string, options?: { readOnly?: boolean }): DatabaseSync {
  const { DatabaseSync: SqliteDatabase } = require('node:sqlite') as typeof import('node:sqlite');
  return options ? new SqliteDatabase(dbPath, options) : new SqliteDatabase(dbPath);
}

export type { DatabaseSync, SQLInputValue };

function ensureColumns(db: DatabaseSync, table: string, columns: ReadonlyArray<{ name: string; ddl: string }>): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map(c => c.name),
  );
  for (const col of columns) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.ddl}`);
    }
  }
}

/** 初始化 STS2 本地账本全部表结构与索引（幂等）。 */
export function initSts2LocalSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS sts2_decision_records (
      decision_id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL,
      character_id INTEGER NOT NULL DEFAULT 2,
      decision_type TEXT NOT NULL,
      act INTEGER NOT NULL,
      floor INTEGER NOT NULL,
      state_json TEXT NOT NULL,
      candidates_json TEXT NOT NULL,
      selected_index INTEGER NOT NULL,
      reason TEXT NOT NULL,
      decision_source TEXT NOT NULL,
      memory_id TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sts2_decision_records_run
      ON sts2_decision_records(character_id, run_id, act, floor);

    CREATE TABLE IF NOT EXISTS sts2_decision_traces (
      decision_id TEXT PRIMARY KEY,
      run_id INTEGER NOT NULL DEFAULT 0,
      decision_type TEXT NOT NULL,
      act INTEGER NOT NULL DEFAULT 0,
      floor INTEGER NOT NULL DEFAULT 0,
      backend TEXT NOT NULL DEFAULT 'local',
      model TEXT,
      status TEXT NOT NULL,
      prompt_chars INTEGER NOT NULL DEFAULT 0,
      query_rounds INTEGER NOT NULL DEFAULT 0,
      queries_json TEXT,
      elapsed_ms INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 1,
      fallback TEXT,
      detail TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sts2_decision_traces_run
      ON sts2_decision_traces(run_id, created_at);

    CREATE TABLE IF NOT EXISTS sts2_run_learning (
      run_id INTEGER PRIMARY KEY,
      character_id INTEGER NOT NULL DEFAULT 2,
      outcome TEXT NOT NULL CHECK(outcome IN ('victory', 'loss')),
      report_json TEXT NOT NULL,
      review_status TEXT NOT NULL DEFAULT 'pending' CHECK(review_status IN ('pending', 'complete')),
      review_json TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sts2_run_memory_receipts (
      run_id INTEGER PRIMARY KEY,
      character_id INTEGER NOT NULL DEFAULT 2,
      memory_id TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sts2_card_usage_battles (
      character_id INTEGER NOT NULL,
      run_id INTEGER NOT NULL,
      room_key TEXT NOT NULL,
      attempt_generation INTEGER NOT NULL,
      collector_epoch TEXT NOT NULL,
      attempt_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      coverage TEXT NOT NULL,
      control_source TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (character_id, run_id, room_key)
    );

    CREATE TABLE IF NOT EXISTS sts2_action_receipts (
      receipt_id TEXT PRIMARY KEY,
      character_id INTEGER NOT NULL DEFAULT 2,
      run_id INTEGER NOT NULL,
      observed_at_ms INTEGER NOT NULL,
      action TEXT NOT NULL,
      success INTEGER NOT NULL,
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_sts2_action_receipts_run
      ON sts2_action_receipts(character_id, run_id);

    CREATE TABLE IF NOT EXISTS sts2_run_requests (
      character_id INTEGER NOT NULL,
      run_id INTEGER NOT NULL,
      run_session_id TEXT NOT NULL,
      source_json TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL,
      PRIMARY KEY (character_id, run_id, run_session_id)
    );

    CREATE TABLE IF NOT EXISTS sts2_practice_plans (
      id TEXT PRIMARY KEY,
      character_id INTEGER NOT NULL DEFAULT 2,
      conversation_id TEXT NOT NULL,
      message_id INTEGER NOT NULL DEFAULT 0,
      source_message_id TEXT NOT NULL DEFAULT '',
      participant_id TEXT NOT NULL,
      speaker TEXT NOT NULL,
      intent_kind TEXT NOT NULL DEFAULT 'acquire_card',
      card_id TEXT NOT NULL,
      card_name TEXT NOT NULL,
      goal TEXT NOT NULL,
      applicability TEXT NOT NULL,
      observation TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned',
      last_reason TEXT,
      adopted_run_id INTEGER,
      acquired_run_id INTEGER,
      acquired_decision_id TEXT,
      review_json TEXT,
      game_character TEXT,
      run_mode TEXT,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(character_id, conversation_id, source_message_id, card_id, intent_kind)
    );

    CREATE TABLE IF NOT EXISTS sts2_learning_issues (
      issue_id TEXT PRIMARY KEY,
      character_id INTEGER NOT NULL DEFAULT 2,
      dedupe_key TEXT NOT NULL UNIQUE,
      run_id INTEGER NOT NULL,
      decision_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      message_id INTEGER,
      source_message_id TEXT,
      kind TEXT NOT NULL,
      question TEXT NOT NULL,
      association TEXT NOT NULL,
      context_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      hypothesis TEXT NOT NULL DEFAULT '',
      next_check TEXT NOT NULL DEFAULT '',
      experience_id TEXT,
      last_review_run_id INTEGER,
      game_character TEXT,
      run_mode TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sts2_learning_issue_reviews (
      issue_id TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      disposition TEXT NOT NULL,
      reason TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      experience_id TEXT,
      next_check TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (issue_id, run_id)
    );

    CREATE TABLE IF NOT EXISTS sts2_teaching_events (
      event_key TEXT PRIMARY KEY,
      issue_id TEXT NOT NULL,
      decision_id TEXT NOT NULL DEFAULT '',
      run_id INTEGER NOT NULL DEFAULT 0,
      stage TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sts2_strategy_experiences (
      experience_id TEXT PRIMARY KEY,
      character_id INTEGER NOT NULL DEFAULT 2,
      decision_type TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      supporting_runs INTEGER NOT NULL DEFAULT 0,
      challenging_runs INTEGER NOT NULL DEFAULT 0,
      source_run_ids TEXT NOT NULL DEFAULT '[]',
      confidence TEXT NOT NULL DEFAULT 'low' CHECK(confidence IN ('low', 'medium', 'high')),
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'retired')),
      counterexample TEXT NOT NULL DEFAULT '',
      lesson_text TEXT NOT NULL DEFAULT '',
      reasoning_text TEXT NOT NULL DEFAULT '',
      game_character TEXT,
      run_mode TEXT,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sts2_strategy_evidence (
      experience_id TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      stance TEXT NOT NULL CHECK(stance IN ('support', 'challenge', 'neutral')),
      evidence TEXT NOT NULL,
      decision_id TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (experience_id, run_id)
    );

    CREATE TABLE IF NOT EXISTS sts2_strategy_conditions (
      experience_id TEXT PRIMARY KEY,
      conditions_json TEXT NOT NULL,
      dependencies_json TEXT NOT NULL,
      status TEXT NOT NULL,
      revision INTEGER NOT NULL,
      since_run_id INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sts2_strategy_learning (
      experience_id TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      principle_key TEXT NOT NULL,
      learning_json TEXT NOT NULL,
      evidence_json TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (experience_id, run_id)
    );

    CREATE TABLE IF NOT EXISTS sts2_strategy_revisions (
      experience_id TEXT NOT NULL,
      run_id INTEGER NOT NULL,
      lesson TEXT NOT NULL,
      applicability TEXT NOT NULL,
      previous_lesson TEXT NOT NULL,
      stance TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (experience_id, run_id)
    );

    CREATE TABLE IF NOT EXISTS sts2_live_state (
      character_id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL,
      observed_at_ms INTEGER NOT NULL,
      state_type TEXT NOT NULL,
      summary TEXT NOT NULL,
      is_streaming INTEGER NOT NULL DEFAULT 0,
      cards_json TEXT NOT NULL DEFAULT '[]',
      conversation_json TEXT NOT NULL DEFAULT '',
      is_playing INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS sts2_chat_permission_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_key TEXT NOT NULL UNIQUE,
      participant_id TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 为已创建的旧版 sts2.sqlite 幂等补充策略正文、淘汰状态与职业/模式隔离列
  ensureColumns(db, 'sts2_strategy_experiences', [
    { name: 'lesson_text', ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: 'reasoning_text', ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: 'status', ddl: "TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'retired'))" },
    { name: 'game_character', ddl: 'TEXT' },
    { name: 'run_mode', ddl: 'TEXT' },
  ]);
  ensureColumns(db, 'sts2_learning_issues', [
    { name: 'game_character', ddl: 'TEXT' },
    { name: 'run_mode', ddl: 'TEXT' },
  ]);
  ensureColumns(db, 'sts2_practice_plans', [
    { name: 'game_character', ddl: 'TEXT' },
    { name: 'run_mode', ddl: 'TEXT' },
  ]);
  // 旧库的建表语句早于新增列，索引必须等列补齐后再建。
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_sts2_strategy_experiences_rank
      ON sts2_strategy_experiences(character_id, status, confidence, supporting_runs);
    CREATE INDEX IF NOT EXISTS idx_sts2_strategy_experiences_scope
      ON sts2_strategy_experiences(character_id, status, game_character, run_mode);
    CREATE INDEX IF NOT EXISTS idx_sts2_learning_issues_scope
      ON sts2_learning_issues(character_id, status, game_character, run_mode);
    CREATE INDEX IF NOT EXISTS idx_sts2_practice_plans_scope
      ON sts2_practice_plans(character_id, conversation_id, status, game_character, run_mode);

    CREATE TABLE IF NOT EXISTS sts2_playbook_rules (
      rule_id TEXT PRIMARY KEY,
      character_id INTEGER NOT NULL DEFAULT 2,
      scope_kind TEXT NOT NULL CHECK(scope_kind IN ('scene', 'entity')),
      scope_key TEXT NOT NULL,
      game_character TEXT NOT NULL DEFAULT 'ALL',
      run_mode TEXT NOT NULL DEFAULT 'ALL',
      rule_text TEXT NOT NULL,
      rationale TEXT NOT NULL DEFAULT '',
      source_kind TEXT NOT NULL DEFAULT 'self',
      source_issue_id TEXT,
      source_run_id INTEGER,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'retired')),
      injected_count INTEGER NOT NULL DEFAULT 0,
      applied_count INTEGER NOT NULL DEFAULT 0,
      confirmed_count INTEGER NOT NULL DEFAULT 0,
      challenged_count INTEGER NOT NULL DEFAULT 0,
      last_challenge_reason TEXT NOT NULL DEFAULT '',
      last_verified_run_id INTEGER,
      last_applied_at TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_sts2_playbook_active
      ON sts2_playbook_rules(character_id, status, scope_kind, scope_key, game_character);

    CREATE TABLE IF NOT EXISTS sts2_playbook_applications (
      run_id INTEGER NOT NULL,
      decision_id TEXT NOT NULL,
      character_id INTEGER NOT NULL DEFAULT 2,
      rule_id TEXT NOT NULL,
      decision_type TEXT NOT NULL DEFAULT '',
      floor INTEGER NOT NULL DEFAULT 0,
      chosen_label TEXT NOT NULL DEFAULT '',
      verdict TEXT,
      verdict_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (run_id, decision_id, rule_id)
    );
    CREATE INDEX IF NOT EXISTS idx_sts2_playbook_apps_run
      ON sts2_playbook_applications(character_id, run_id);

    CREATE TABLE IF NOT EXISTS sts2_character_playstyles (
      character_id INTEGER NOT NULL DEFAULT 2,
      game_character TEXT NOT NULL,
      style_summary TEXT NOT NULL DEFAULT '',
      favorites_json TEXT NOT NULL DEFAULT '[]',
      aversions_json TEXT NOT NULL DEFAULT '[]',
      preferred_archetypes_json TEXT NOT NULL DEFAULT '[]',
      draft_style TEXT NOT NULL DEFAULT '',
      route_risk_style TEXT NOT NULL DEFAULT '',
      recent_win_archetypes_json TEXT NOT NULL DEFAULT '[]',
      winning_builds_json TEXT NOT NULL DEFAULT '[]',
      boss_failure_builds_json TEXT NOT NULL DEFAULT '[]',
      staple_cards_json TEXT NOT NULL DEFAULT '[]',
      win_runs INTEGER NOT NULL DEFAULT 0,
      loss_runs INTEGER NOT NULL DEFAULT 0,
      source_run_ids TEXT NOT NULL DEFAULT '[]',
      revision INTEGER NOT NULL DEFAULT 1,
      locked_by_operator INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (character_id, game_character)
    );
  `);
  // 为已创建的旧版 sts2_playbook_rules 幂等补充实测验证计数与推翻原因列
  ensureColumns(db, 'sts2_playbook_rules', [
    { name: 'confirmed_count', ddl: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'challenged_count', ddl: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'last_challenge_reason', ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: 'last_verified_run_id', ddl: 'INTEGER' },
  ]);
  // 为已创建的旧版 sts2_character_playstyles 幂等补充多维度牌风画像与胜负样本列
  ensureColumns(db, 'sts2_character_playstyles', [
    { name: 'preferred_archetypes_json', ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: 'draft_style', ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: 'route_risk_style', ddl: "TEXT NOT NULL DEFAULT ''" },
    { name: 'recent_win_archetypes_json', ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: 'winning_builds_json', ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: 'boss_failure_builds_json', ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: 'staple_cards_json', ddl: "TEXT NOT NULL DEFAULT '[]'" },
    { name: 'win_runs', ddl: 'INTEGER NOT NULL DEFAULT 0' },
    { name: 'loss_runs', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  ]);
  // 为已创建的旧版 sts2_decision_traces 幂等补充实际查询词明细列
  ensureColumns(db, 'sts2_decision_traces', [
    { name: 'queries_json', ddl: 'TEXT' },
  ]);
}

/** 聚合计算归属当前自主游玩 Agent 的全部局号（升序去重）。 */
export function querySts2AgentRunIds(db: DatabaseSync, characterId = 2): number[] {
  const rows = db.prepare(`
    SELECT run_id FROM sts2_run_learning
      WHERE character_id = ?
        AND json_valid(report_json)
        AND json_extract(report_json, '$.controlSource') = 'agent'
    UNION
    SELECT run_id FROM sts2_action_receipts
      WHERE character_id = ?
        AND success = 1
        AND action IN (
          'start_solo_run', 'takeover_solo_run',
          'start_stream_run', 'takeover_stream_run',
          'start_stream_auto_run', 'takeover_stream_auto_run'
        )
    UNION
    SELECT run_id FROM sts2_decision_records
      WHERE character_id = ?
        AND decision_source IN ('local_model', 'deterministic', 'route_plan', 'audience',
          'neighbor_persona', 'heuristic_fallback')
  `).all(characterId, characterId, characterId) as Array<{ run_id: number }>;

  return [...new Set(rows.map(row => Number(row.run_id)).filter(id => Number.isSafeInteger(id) && id > 0))]
    .sort((a, b) => a - b);
}
