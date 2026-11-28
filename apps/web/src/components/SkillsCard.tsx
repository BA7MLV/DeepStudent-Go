import { useEffect, useRef, useState } from 'react';
import { learningId, saveSkillPackage, learningEdit, submitLearning } from '../client/learning';
import { Button, Chip, Drawer, EmptyState, Input, Switch, TextArea, TextField } from '@heroui/react';
import { Field, SectionCard, Sym, confirmDialog, toast } from '../ui';
import { useIsMobile } from '../utils/useMobile';
import { db, type SkillRow, type SkillRefRow } from '../store/db';
import { importSkillFile } from '../skills/store';
import { BUILTIN_SKILLS, LEGACY_HANDOUT_SKILLS } from '../skills/builtin';
import { isLegacyHandoutSkill } from '../skills/catalog';
import { useSkillCatalog } from '../skills/useSkillCatalog';
import { readSkillReferences } from '../skills/demand';
import { cloud } from '../cloud/state';
import { accountLifetime, type AccountLifetime } from '../client/account-lifecycle';
import type { SkillIndexItem } from '@wangke/contracts/client-runtime';
import { useTranslation } from 'react-i18next';
import PersistentError from './PersistentError';

interface Draft {
  mcpRequired?: string[];
  id?: number; // 编辑已有 skill 时携带
  builtin: boolean;
  name: string;
  description: string;
  body: string;
  refs: Pick<SkillRefRow, 'path' | 'body'>[];
}

/** 设置页「写作技能」卡片：管理可注入讲义生成与问答的 skill（SKILL.md 单文件或含 references/ 的 zip 包） */
export default function SkillsCard() {
  const { t } = useTranslation('settings');
  const { t: feedback } = useTranslation('interface');
  const { rows: skills = [], ready, error, retry } = useSkillCatalog();
  const [showLegacy, setShowLegacy] = useState(false);
  const [page, setPage] = useState(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftBaseline, setDraftBaseline] = useState('');
  const mobile = useIsMobile();
  const draftDirty = draft !== null && JSON.stringify(draft) !== draftBaseline;
  const fileRef = useRef<HTMLInputElement>(null);
  const supportFileRef = useRef<HTMLInputElement>(null);
  const [draftError, setDraftError] = useState('');
  const [saving, setSaving] = useState(false);
  const [reading, setReading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const importFlight = useRef(false);
  const generation = useRef(0);
  const draftLifetime = useRef<AccountLifetime | undefined>(undefined);
  useEffect(() => () => { ++generation.current; }, []);

  // A discovery DTO is not a complete definition. Never spread it into a write.
  const readDefinition = async (id: number): Promise<SkillRow> => {
    const database = db;
    const row = cloud.enabled ? await (await import('../client/private-records')).readPrivateRecord<SkillRow>('skills', id) : await database.skills.get(id);
    if (database !== db) throw new Error('client_account_changed');
    if (!row) throw new Error('skill_missing');
    return row;
  };

  const editSkill = async (metadata: SkillIndexItem) => {
    const fence = ++generation.current;
    const lifetime = cloud.enabled ? accountLifetime(cloud.userId) : undefined;
    setReading(true);
    try {
      const [skill, refs] = await Promise.all([readDefinition(metadata.id), cloud.enabled
        ? readSkillReferences(metadata.id).then(rows => rows.map(row => row.value as unknown as SkillRefRow))
        : db.skillRefs.where('skillId').equals(metadata.id).toArray()]);
      lifetime?.assertCurrent();
      if (fence !== generation.current) return;
      draftLifetime.current = lifetime;
      setDraftError('');
      const next = { ...skill, builtin: !!skill.builtin, refs };
      setDraftBaseline(JSON.stringify(next));
      setDraft(next);
    } catch {
      if (fence === generation.current) setActionError(t('skillPicker.loadError'));
    } finally { if (fence === generation.current) setReading(false); }
  };

  const addSupportFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fence = generation.current, lifetime = draftLifetime.current;
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    try {
      const refs = await Promise.all(files.map(async (file) => {
        if (!/\.(md|markdown|txt|csv|json|ya?ml)$/i.test(file.name)) {
          throw new Error(`不支持 ${file.name}，请添加文本文件`);
        }
        return { path: `references/${file.name}`, body: await file.text() };
      }));
      lifetime?.assertCurrent();
      if (fence !== generation.current) return;
      setDraft((current) => {
        if (!current) return current;
        const merged = new Map(current.refs.map((ref) => [ref.path, ref]));
        for (const ref of refs) merged.set(ref.path, ref);
        return { ...current, refs: [...merged.values()] };
      });
      setDraftError('');
    } catch (error) {
      setDraftError(error instanceof Error ? error.message : '添加文件失败，请重试');
    }
  };

  const toggle = async (metadata: SkillIndexItem, enabled: boolean) => {
    try {
      const skill = await readDefinition(metadata.id);
      await submitLearning([learningEdit({ kind: 'skillDefinition', expected: skill, value: { ...skill, enabled: enabled ? 1 : 0 } } as any)], [`skill:${skill.id}`]);
    } catch { setActionError(t('skillPicker.saveError')); }
  };

  const importFiles = async (files: File[]) => {
    if (importFlight.current) return;
    importFlight.current = true; setImporting(true); setActionError(null);
    let ok = 0;
    const failures: string[] = [];
    for (const f of files) {
      try {
        await importSkillFile(f);
        ok++;
      } catch (e) {
        failures.push(`${f.name}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (ok > 0) {
      setShowLegacy(false);
      toast.success(feedback('feedback.skillsImported', { count: ok }));
    }
    if (failures.length) setActionError(failures.join('\n'));
    importFlight.current = false; setImporting(false);
  };

  const onPickFiles = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ''; // 允许重复选同一文件
    if (files.length) void importFiles(files);
  };

  const saveDraft = async () => {
    if (!draft || saving) return;
    const name = draft.name.trim();
    const body = draft.body.trim();
    if (!name || !draft.description.trim() || !body) {
      setDraftError('请填写名称、描述和说明');
      return;
    }
    const row = { name, description: draft.description.trim(), body, mcpRequired: draft.mcpRequired, updatedAt: Date.now() };
    setSaving(true);
    try {
      draftLifetime.current?.assertCurrent();
      {
        const { refs: originalRefs, builtin, ...baseline } = JSON.parse(draftBaseline) as Draft & { enabled?: 0 | 1; updatedAt: number };
        const expected = baseline.id != null && !builtin ? { ...baseline, builtin: 0 as const, enabled: baseline.enabled ?? 1 } : null;
        await saveSkillPackage(expected, { ...expected, ...row, id: expected?.id ?? learningId(), enabled: expected?.enabled ?? 1, builtin: 0 }, draft.refs, expected ? originalRefs as SkillRefRow[] : undefined);
      }
      setDraft(null);
      setShowLegacy(false);
      toast.success('已保存');
    } catch {
      setDraftError(t('skillPicker.saveError'));
    } finally {
      setSaving(false);
    }
  };

  const closeDraft = async () => {
    if (saving) return;
    if (draftDirty && !await confirmDialog({
      headline: '放弃未保存的技能修改？',
      description: '本次修改的名称、说明和支持文件都不会保存。',
      confirmText: '放弃修改', danger: true,
    })) return;
    setDraft(null);
    ++generation.current;
    setDraftError('');
  };

  const removeSkill = async (metadata: SkillIndexItem) => {
    try { await saveSkillPackage(await readDefinition(metadata.id), null, []); }
    catch { setActionError(t('skillPicker.saveError')); }
  };

  const resetBuiltin = async (metadata: SkillIndexItem) => {
    try {
      const skill = await readDefinition(metadata.id);
      const src = [...BUILTIN_SKILLS, ...LEGACY_HANDOUT_SKILLS].find((s) => s.name === skill.name);
      if (!src) return;
      const patch = { description: src.description, body: src.body, updatedAt: Date.now() };
      await submitLearning([learningEdit({ kind: 'skillDefinition', expected: skill, value: { ...skill, ...patch } } as any)], [`skill:${skill.id}`]);
      toast.success('已重置为内置版本');
    } catch { setActionError(t('skillPicker.saveError')); }
  };

  const visibleSkills = skills.filter((skill) => isLegacyHandoutSkill(skill) === showLegacy);
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visibleSkills.length / 50) - 1));
  const pageSkills = visibleSkills.slice(currentPage * 50, (currentPage + 1) * 50);

  return (
    <SectionCard
      title="写作技能"
      testId="card-skills"
      actions={
        <>
          <Button variant="secondary" isDisabled={importing} data-testid="btn-skill-import" onPress={() => fileRef.current?.click()}>
            <Sym name="upload" />
            导入
          </Button>
          <Button
            variant="primary"
            data-testid="btn-skill-new"
            onPress={() => {
              ++generation.current; setReading(false);
              draftLifetime.current = cloud.enabled ? accountLifetime(cloud.userId) : undefined;
              setDraftError('');
              const next = { builtin: false, name: '', description: '', body: '', refs: [] };
              setDraftBaseline(JSON.stringify(next));
              setDraft(next);
            }}
          >
            <Sym name="add" />
            新建
          </Button>
          <input
            ref={fileRef}
            type="file"
            accept=".md,.markdown,.zip"
            multiple
            hidden
            onChange={onPickFiles}
          />
        </>
      }
    >
      <PersistentError title={feedback('feedback.skillsFailed')} text={actionError} onClose={() => setActionError(null)} />
      <div className="mb-3 text-muted">
        课程讲义统一加载写作、数学、编程、行测与申论规范，专题按需读取。支持 SKILL.md 单文件（.md）或含 references/
        参考文档的 zip 包；技能正文会注入提示词，请只导入可信来源。
      </div>
      <Button variant="tertiary" size="sm" className="mb-3" data-testid="skill-catalog-mode" onPress={() => { setShowLegacy(!showLegacy); setPage(0); }}>
        {showLegacy ? '返回日常技能' : '管理旧版讲义规范'}
      </Button>
      {showLegacy && <div className="mb-3 text-muted">这些规范仅供旧版 IR 讲义流水线使用，保留原有启停设置；日常对话使用「课程讲义」及其参考文档。</div>}

      {error && <div role="status" data-testid="skills-load-error">{t('skillPicker.loadError')} <Button size="sm" variant="tertiary" onPress={() => void retry().catch(() => {})}>{t('skillPicker.retry')}</Button></div>}
      {(!ready || reading) && <p role="status">{t('skillPicker.loading')}</p>}
      {visibleSkills.length === 0 && ready ? (
        <EmptyState data-testid="skill-empty">暂无技能</EmptyState>
      ) : (
        <div className="flex flex-col">
          {pageSkills.map((skill) => (
            <SkillItem
              key={skill.id}
              skill={skill}
              refCount={skill.refCount}
              onToggle={(enabled) => void toggle(skill, enabled)}
              onEdit={() => void editSkill(skill)}
              onReset={async () => {
                if (await confirmDialog({ headline: '重置为内置版本？', confirmText: '重置' })) {
                  void resetBuiltin(skill);
                }
              }}
              onDelete={async () => {
                if (
                  await confirmDialog({
                    headline: `删除技能「${skill.name}」？`,
                    confirmText: '删除',
                  })
                ) {
                  void removeSkill(skill);
                }
              }}
            />
          ))}
        </div>
      )}

      {visibleSkills.length > 50 && <div className="flex items-center gap-2" data-testid="skills-pagination">
        <Button variant="tertiary" isDisabled={currentPage === 0} data-testid="skills-previous" onPress={() => setPage(currentPage - 1)}>{t('skillPicker.previousPage')}</Button>
        <span>{currentPage + 1} / {Math.ceil(visibleSkills.length / 50)}</span>
        <Button variant="tertiary" isDisabled={(currentPage + 1) * 50 >= visibleSkills.length} data-testid="skills-next" onPress={() => setPage(currentPage + 1)}>{t('skillPicker.nextPage')}</Button>
      </div>}

      <Drawer.Root isOpen={draft != null} onOpenChange={(open) => { if (!open) void closeDraft(); }}>
        <Drawer.Backdrop variant="opaque">
          <Drawer.Content placement={mobile ? 'bottom' : 'right'} className={mobile ? 'max-h-[90vh]' : 'w-[min(42rem,100vw)]'}>
            <Drawer.Dialog data-testid="skill-dialog">
              <Drawer.Header>
                <Drawer.Heading>
                  {draft?.id == null
                    ? '新建技能'
                    : draft.builtin
                    ? `查看「${draft.name}」`
                    : `编辑「${draft.name}」`}
                </Drawer.Heading>
                <Drawer.CloseTrigger aria-label="取消" />
              </Drawer.Header>
              <Drawer.Body>
                {draft && (
                  <>
                    {draft.builtin && (
                      <div className="text-muted">
                        内置技能不可直接修改，保存时将创建副本，原版可随时重置恢复。
                      </div>
                    )}
                    <h3 className="mt-4 text-base font-semibold text-balance">基础信息</h3>
                    <Field label="名称 *">
                      {/* data-testid 挂在 TextField 包装层上：e2e 用 `[data-testid="skill-name"] input`
                          定位控件（替 mdui-text-field 宿主持有内部 input 的结构）。 */}
                      <TextField aria-label="名称" isRequired data-testid="skill-name" fullWidth>
                        <Input
                          value={draft.name}
                          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                        />
                      </TextField>
                    </Field>
                    <Field label="描述 *" hint="简要描述技能的用途，以及适合在什么场景下使用。">
                      <TextField aria-label="描述" isRequired data-testid="skill-desc" fullWidth>
                        <Input
                          value={draft.description}
                          placeholder="一句话说明这个技能的用途"
                          onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                        />
                      </TextField>
                    </Field>
                    <Field label="说明" hint="支持 Markdown，用于指导 AI 如何执行这个技能。">
                      <TextField aria-label="说明" isRequired data-testid="skill-body" fullWidth>
                        <TextArea
                          rows={10}
                          value={draft.body}
                          style={{ fontFamily: 'monospace' }}
                          onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                        />
                      </TextField>
                    </Field>
                    <section className="py-4" aria-labelledby="skill-support-files">
                      <div className="flex items-center justify-between gap-3">
                        <h3 id="skill-support-files" className="text-base font-semibold text-balance">支持文件</h3>
                        <Button variant="secondary" size="sm" onPress={() => supportFileRef.current?.click()} data-testid="skill-add-files">
                          <Sym name="add" />添加文件
                        </Button>
                        <input ref={supportFileRef} type="file" accept=".md,.markdown,.txt,.csv,.json,.yaml,.yml" multiple hidden onChange={(e) => void addSupportFiles(e)} />
                      </div>
                      <p className="mt-2 text-xs text-muted text-pretty">添加参考资料供技能使用，支持 Markdown、TXT、CSV、JSON 和 YAML；同名文件将替换。</p>
                      {draft.refs.length ? (
                        <ul className="mt-3 divide-y divide-border rounded-lg border border-border px-3">
                          {draft.refs.map((ref) => (
                            <li key={ref.path} className="flex items-center gap-2 py-2">
                              <Sym name="description" />
                              <span className="min-w-0 flex-1 truncate text-sm" title={ref.path}>{ref.path}</span>
                              <Button isIconOnly size="sm" variant="tertiary" aria-label={`移除 ${ref.path}`} onPress={() => setDraft({ ...draft, refs: draft.refs.filter((item) => item.path !== ref.path) })}>
                                <Sym name="close" />
                              </Button>
                            </li>
                          ))}
                        </ul>
                      ) : <p className="mt-3 text-sm text-muted">暂无支持文件</p>}
                    </section>
                    {draftError && <p role="alert" className="text-sm text-danger">{draftError}</p>}
                  </>
                )}
              </Drawer.Body>
              <Drawer.Footer>
                <Button variant="tertiary" data-testid="skill-cancel" onPress={() => void closeDraft()}>
                  取消
                </Button>
                <Button variant="primary" isDisabled={saving} data-testid="skill-save" onPress={() => void saveDraft()}>
                  {saving ? '保存中…' : draft?.builtin ? '存为副本' : '保存'}
                </Button>
              </Drawer.Footer>
            </Drawer.Dialog>
          </Drawer.Content>
        </Drawer.Backdrop>
      </Drawer.Root>
    </SectionCard>
  );
}

/**
 * 单个技能行。
 *
 * 为什么不用 HeroUI 的 ListBox.Item：一行里要放「标题 + 描述 + 开关 + 两个操作按钮」
 * 四组内容，列表项的预设布局塞不下，所以直接用 flex + 设计令牌搭，行为与视觉都完全可控。
 *
 * 开关走标准 React props（isSelected + onChange）。
 */
function SkillItem({
  skill,
  refCount,
  onToggle,
  onEdit,
  onReset,
  onDelete,
}: {
  skill: SkillIndexItem;
  refCount: number;
  onToggle: (enabled: boolean) => void;
  onEdit: () => void;
  onReset: () => void;
  onDelete: () => void;
}) {
  return (
    <div
      className="flex items-center gap-2 rounded-md px-2 py-3 transition-colors hover:bg-default-soft"
      data-testid="skill-row"
      data-skill-id={skill.id}
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base text-foreground">{skill.name}</span>
          {/* 静态标记用 Chip：这里不在 label 里，没有嵌套可交互元素的问题 */}
          {!!skill.builtin && (
            <Chip variant="soft" size="sm">
              <Chip.Label>内置</Chip.Label>
            </Chip>
          )}
          {refCount > 0 && (
            <Chip variant="soft" size="sm">
              <Chip.Label>{refCount} 篇参考文档</Chip.Label>
            </Chip>
          )}
        </div>
        <div className="mt-0.5 truncate text-xs text-muted">{skill.description || '（无描述）'}</div>
      </div>
      <Switch
        className="shrink-0"
        isSelected={!!skill.enabled}
        onChange={onToggle}
        data-testid="skill-toggle"
        aria-label={`启用「${skill.name}」`}
      >
        <Switch.Content>
          <Switch.Control><Switch.Thumb /></Switch.Control>
        </Switch.Content>
      </Switch>
      <Button className="shrink-0" variant="tertiary" data-testid="skill-edit" onPress={onEdit}>
        <Sym name="edit" />
        {skill.builtin ? '查看' : '编辑'}
      </Button>
      {skill.builtin ? (
        <Button
          isIconOnly
          variant="tertiary"
          size="sm"
          className="shrink-0"
          data-testid="skill-reset"
          aria-label="重置为内置版本"
          onPress={onReset}
        >
          <Sym name="refresh" />
        </Button>
      ) : (
        <Button
          isIconOnly
          variant="tertiary"
          size="sm"
          className="shrink-0"
          data-testid="skill-delete"
          aria-label="删除技能"
          onPress={onDelete}
        >
          <Sym name="delete" />
        </Button>
      )}
    </div>
  );
}
