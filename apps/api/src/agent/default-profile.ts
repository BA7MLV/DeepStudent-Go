import crypto from 'node:crypto';
import type { ProjectRepository } from '../projects/repository.js';
import { ProjectError } from '../projects/files.js';
import type { DatabaseStore } from '../storage/database.js';
import { agentProfileRowSchema, expectRow, type AgentProfileRow } from '../storage/row-schema.js';

/** Only bootstrap and admitted writes may provision a default profile. */
export function ensureDefaultAgent(store: DatabaseStore, projects: ProjectRepository, owner: string, projectId?: string | null) {
  return store.db.transaction(() => {
    // An existing default keeps its identity, configuration and workspace grants.
    const existing = expectRow<AgentProfileRow>(agentProfileRowSchema, store.db.prepare("SELECT * FROM agent_profiles WHERE owner_id=? AND name IN ('DeepStudent Go', 'Wangke Bot') ORDER BY created_at LIMIT 1").get(owner), 'agent_profile_row_invalid');
    if (existing) return existing;
    if (projectId) {
      projects.writable(owner, projectId);
      // A new profile has no grant except in the Bot workspace. Don't create
      // a workspace on disk for a scoped thread that would be rejected anyway.
      if (!store.statement('SELECT 1 FROM bot_workspaces WHERE owner_id=? AND project_id=?').get(owner, projectId)) throw new ProjectError('project_access_denied', 403);
    }
    const now = new Date().toISOString();
    const row: AgentProfileRow = { id: crypto.randomUUID(), owner_id: owner, name: 'DeepStudent Go', avatar: null, role: '本机学习助手', system_prompt: 'You are DeepStudent Go, a safe learning assistant.', enabled: 1, created_at: now, updated_at: now };
    store.db.prepare('INSERT INTO agent_profiles(id,owner_id,name,avatar,role,system_prompt,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(row.id, row.owner_id, row.name, row.avatar, row.role, row.system_prompt, row.enabled, row.created_at, row.updated_at);
    projects.provisionAgent(owner, row.id);
    return row;
  }).immediate();
}
