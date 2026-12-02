/**
 * 讲义结构化视图：按 IR 块渲染公文风格 HTML（替代 docx-preview 只读预览）。
 * 每个文字块支持：触摸端左滑 / 桌面端 hover → 「AI 改写」（预设+自由输入，预览后接受）或「手动编辑」；
 * 修改经 persistHandoutEdit 重建 DOCX 写回同一行，下载的 DOCX 与预览始终一致。
 *
 * 阶段 3 迁移：antd Button/Input/Modal 换为 HeroUI 的 Button / TextArea / Input / Modal；
 * 手动编辑从块内联改为受控对话框（handout-edit-dialog），逻辑与 .hd-* 结构逐行保留。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Input, Modal, TextArea } from '@heroui/react';
import { db, type HandoutRow } from '../store/db';
import { cloudBlobUrl, isCloudBlob } from '../store/cloudBlob';
import type { Block } from '../handout/ir';
import type { HandoutSection } from '../handout/docx';
import { h1Num, h2Num } from '../handout/styles';
import { ensureHandoutPreviewFonts } from '../handout/previewFonts';
import { useHandoutReadingPos } from '../handout/useReadingPos';
import { blockToText, persistHandoutEdit, rewriteBlockWithLLM } from '../pipelines/handoutEdit';
import { LoadingButton, Sym, toast, MODAL_CONTAINER_CLASS } from '../ui';
import type { LatestHandout } from '@wangke/contracts/client-runtime';
import { accountLifecycle } from '../client/account-lifecycle';
import { usePageOriginals } from '../client/usePageOriginals';
import { useEditorDraft } from '../client/useEditorDraft';
import { commandDigest } from '../client/command-digest';
import { EditorDraftActions } from './EditorDraftActions';
import { validEditorDraftContent } from '@wangke/contracts/editor-drafts';
import { useTranslation } from 'react-i18next';
import { DialogBody } from '../ui/DialogBody';

/** 编辑目标：课程概述段 / 章节标题 / 节内某个内容块 */
type Target = { kind: 'summary' } | { kind: 'heading'; sec: number } | { kind: 'block'; sec: number; idx: number };

const keyOf = (t: Target): string =>
  t.kind === 'summary' ? 'sum' : t.kind === 'heading' ? `h${t.sec}` : `s${t.sec}b${t.idx}`;

/** 滑动操作区宽度（AI 改写 + 编辑 两个按钮） */
const SWIPE_W = 136;

export default function HandoutDocView({ handout, media, onRetainDocument }: { handout: HandoutRow; media?: LatestHandout['media']; onRetainDocument?: (retain: boolean) => void }) {
  const { t } = useTranslation('settings');
  const [doc, setDoc] = useState<{ summary: string; sections: HandoutSection[] } | null>(null);
  const [videoName, setVideoName] = useState('');
  const [frameUrls, setFrameUrls] = useState<Map<number, string>>(new Map());
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<Target | null>(null);
  const [aiTarget, setAiTarget] = useState<Target | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiDraft, setAiDraft] = useState<{ key: string; block: Block } | null>(null);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const editingBaseline = useRef(handout);
  usePageOriginals(() => aiDraft ? [{ kind: 'handoutDraft', key: `${handout.id}:${aiDraft.key}`,
    input: { original: editingBaseline.current, proposal: aiDraft.block } }] : []);
  const savingRef = useRef(0);
  /** 滚动容器（位置记忆的坐标系）与文档内容（观察高度变化用） */
  const scrollRef = useRef<HTMLDivElement>(null);
  const docRef = useRef<HTMLDivElement>(null);
  const identity = useRef({ database: db, lifetime: accountLifecycle.current(), active: true });
  const current = () => identity.current.active && identity.current.database === db && (!identity.current.lifetime || identity.current.lifetime.current());
  useEffect(() => {
    identity.current.active = true;
    return () => { identity.current.active = false; };
  }, []);

  useEffect(() => {
    onRetainDocument?.(!!editTarget || !!aiTarget || !!aiDraft || aiBusy || saveState === 'saving' || saveState === 'error');
  }, [editTarget, aiTarget, aiDraft, aiBusy, saveState, onRetainDocument]);

  useEffect(() => ensureHandoutPreviewFonts(), []);

  // 初始化 / 切换到另一份讲义时重载（编辑落盘 update 同一行，id 不变，不会触发重置）
  useEffect(() => {
    if (editingBaseline.current.id === handout.id && (editTarget || aiTarget || aiDraft || savingRef.current || saveState === 'error')) return;
    editingBaseline.current = handout;
    try {
      const outline = JSON.parse(handout.outlineJson) as { summary?: string };
      const sections = JSON.parse(handout.sectionsJson ?? '[]') as HandoutSection[];
      setDoc({ summary: outline.summary ?? '', sections });
    } catch {
      setDoc(null);
    }
    setOpenKey(null);
    setEditTarget(null);
    setAiTarget(null);
    setAiDraft(null);
  }, [handout.id, handout.outlineJson, handout.sectionsJson]);

  useEffect(() => {
    if (media) { setVideoName(media.courseName); return; }
    let active = true;
    void db.videos.get(handout.videoId).then((v) => { if (active) setVideoName(v?.name ?? ''); });
    return () => { active = false; };
  }, [handout.videoId, media]);

  // 配图：frames 表（VL 帧）→ objectURL；重新生成讲义（id 变化）时 frames 已刷新，需重读
  useEffect(() => {
    if (media) {
      setFrameUrls(new Map(media.frames.flatMap(frame => { const url = cloudBlobUrl(frame.blob); return url ? [[Math.floor(frame.ts), url] as const] : []; })));
      return;
    }
    let alive = true;
    const urls: string[] = [];
    void db.frames
      .where('videoId')
      .equals(handout.videoId)
      .toArray()
      .then((rows) => {
        if (!alive) return;
        const m = new Map<number, string>();
        for (const r of rows) {
          const u = cloudBlobUrl(r.blob) ?? URL.createObjectURL(r.blob as Blob);
          m.set(Math.floor(r.ts), u);
          if (r.blob instanceof Blob) urls.push(u);
        }
        setFrameUrls(m);
      });
    return () => {
      alive = false;
      urls.forEach((u) => URL.revokeObjectURL(u));
      setFrameUrls(new Map());
    };
  }, [handout.videoId, handout.id, media]);

  // 「已保存」提示短暂停留后消失
  useEffect(() => {
    if (saveState !== 'saved') return;
    const t = setTimeout(() => setSaveState('idle'), 2500);
    return () => clearTimeout(t);
  }, [saveState]);

  // ── 阅读位置：打开落回上次 + 滚动写回（实现与理由见 handout/useReadingPos.ts）────
  useHandoutReadingPos({
    enabled: doc != null,
    handoutId: handout.id,
    readPos: handout.readPos,
    scrollRef,
    docRef,
  });

  const getBlock = (t: Target): Block | null => {
    if (!doc) return null;
    if (t.kind === 'summary') return { type: 'lead', text: doc.summary };
    if (t.kind === 'heading') return { type: 'h2', text: doc.sections[t.sec]?.heading ?? '' };
    return doc.sections[t.sec]?.blocks[t.idx] ?? null;
  };

  const commitDoc = (next: { summary: string; sections: HandoutSection[] }, target: Target, raw?: Block) => {
    if (!current()) return;
    onRetainDocument?.(true);
    setDoc(next);
    savingRef.current += 1;
    setSaveState('saving');
    persistHandoutEdit(editingBaseline.current, next.sections, next.summary, { target: keyOf(target), block: raw })
      .then(() => { if (current() && savingRef.current === 1) setSaveState('saved'); })
      .catch(() => { if (current()) { setSaveState('error'); toast.error(t('recovery.handoutSaveUnconfirmed')); } })
      .finally(() => {
        savingRef.current -= 1;
      });
  };

  const applyEdit = (t: Target, b: Block, raw?: Block) => {
    if (!doc) return;
    if (t.kind === 'summary') {
      if ('text' in b) commitDoc({ ...doc, summary: b.text }, t, raw);
      return;
    }
    const sections = doc.sections.map((s, i) => {
      if (i !== t.sec) return s;
      if (t.kind === 'heading') return 'text' in b ? { ...s, heading: b.text } : s;
      const blocks = s.blocks.slice();
      blocks[t.idx] = b;
      return { ...s, blocks };
    });
    commitDoc({ ...doc, sections }, t, raw);
  };

  const submitAi = async (t: Target, instruction: string) => {
    if (!current()) return;
    const block = getBlock(t);
    if (!block || !doc) return;
    setAiBusy(true);
    try {
      const secIdx = t.kind === 'summary' ? -1 : t.sec;
      const heading = secIdx >= 0 ? doc.sections[secIdx]?.heading : undefined;
      let prev: string | undefined;
      let next: string | undefined;
      if (t.kind === 'block') {
        const arr = doc.sections[t.sec].blocks;
        prev = arr[t.idx - 1] ? blockToText(arr[t.idx - 1]).slice(0, 120) : undefined;
        next = arr[t.idx + 1] ? blockToText(arr[t.idx + 1]).slice(0, 120) : undefined;
      }
      const rewritten = await rewriteBlockWithLLM(block, instruction, { title: handout.title, heading, prev, next });
      if (current()) setAiDraft({ key: keyOf(t), block: rewritten });
    } catch (e) {
      if (current()) toast.error(`AI 改写失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (current()) setAiBusy(false);
    }
  };

  if (!doc) {
    return (
      <div className="hd-scroll" data-testid="handout-doc">
        <div style={{ color: 'var(--muted)', padding: 16, textAlign: 'center' }}>
          讲义内容解析失败，请重新生成讲义
        </div>
      </div>
    );
  }

  const created = new Date(handout.createdAt);
  const dateStr = `${created.getFullYear()}年${created.getMonth() + 1}月${created.getDate()}日`;

  const renderEditable = (
    t: Target,
    block: Block,
    label: string | undefined,
    /** 显示层变换（如节标题加「一、」编号）；编辑/AI 改写始终面对原始文本 */
    displayTransform?: (b: Block) => Block,
  ) => {
    const k = keyOf(t);
    const draft = aiDraft?.key === k ? aiDraft.block : null;
    const show = (b: Block) => (displayTransform ? displayTransform(b) : b);
    // 划词提问的位置描述：讲义里没有页码，用「第 N 节 + 块编号」定位最实在
    const askLabel =
      t.kind === 'summary'
        ? '讲义 · 概述'
        : t.kind === 'heading'
          ? `讲义 · 第 ${t.sec + 1} 节标题`
          : `讲义 · 第 ${t.sec + 1} 节${label ? ` ${label}` : ''}`;
    // 单独取一份用于收窄类型：TS 不能跨 show() 这个函数调用做类型收窄
    const shown = show(block);
    return (
      <EditableBlock
        key={k}
        // 阅读位置的锚点：与 keyOf 同形，写进 data-hd-anchor 供 readingPos 找回
        anchor={k}
        hasAi={block.type !== 'figure'}
        locked={editTarget !== null || aiBusy}
        swipeOpen={openKey === k}
        // 图片块有对应时间点，引用块因此能带上可点击的 [mm:ss]
        ask={{ label: askLabel, time: shown.type === 'figure' ? shown.ts : undefined }}
        onSwipeOpen={() => setOpenKey(k)}
        onSwipeClose={() => setOpenKey(null)}
        onStartEdit={() => {
          onRetainDocument?.(true);
          setOpenKey(null);
          setAiTarget(null);
          setAiDraft(null);
          setEditTarget(t);
        }}
        onStartAi={
          block.type === 'figure'
            ? undefined
            : () => {
                onRetainDocument?.(true);
                setOpenKey(null);
                setEditTarget(null);
                setAiDraft(null);
                setAiTarget(t);
              }
        }
      >
        {draft && (
          <div className="hd-ai-old">
            <BlockBody block={show(block)} label={label} frameUrls={frameUrls} />
          </div>
        )}
        <div className={draft ? 'hd-ai-new' : undefined}>
          <BlockBody block={show(draft ?? block)} label={label} frameUrls={frameUrls} />
        </div>
        {draft ? (
          <div className="hd-ai-bar">
            <Button
              variant="tertiary"
              onPress={() => {
                setAiDraft(null);
                setAiTarget(null);
              }}
            >
              放弃
            </Button>
            <Button
              variant="primary"
              onPress={() => {
                applyEdit(t, draft);
                setAiDraft(null);
                setAiTarget(null);
              }}
            >
              接受
            </Button>
          </div>
        ) : (
          aiTarget &&
          keyOf(aiTarget) === k && (
            <AiPanel
              scope={{ original: editingBaseline.current, target: k }}
              busy={aiBusy}
              onSubmit={(instruction) => void submitAi(t, instruction)}
              onClose={() => setAiTarget(null)}
            />
          )
        )}
      </EditableBlock>
    );
  };

  return (
    <div
      className="hd-scroll"
      data-testid="handout-doc"
      ref={scrollRef}
      onScroll={() => openKey && setOpenKey(null)}
    >
      <div className="hd-doc" ref={docRef}>
        <div className="hd-save-state">
          {saveState === 'saving' ? '正在保存修改…' : saveState === 'saved' ? '修改已保存到服务器' : saveState === 'error' ? t('recovery.handoutSaveUnconfirmed') : ' '}
        </div>
        <div className="hd-title">{handout.title}</div>
        <div className="hd-meta">
          {videoName && <div>课程：{videoName}</div>}
          <div>{dateStr}</div>
        </div>

        {doc.summary.trim() &&
          renderEditable({ kind: 'summary' }, { type: 'lead', text: doc.summary }, undefined)}

        {doc.sections.map((sec, si) => {
          let figNo = 1;
          let tblNo = 1;
          let h2No = 0;
          return (
            <section key={si}>
              {renderEditable({ kind: 'heading', sec: si }, { type: 'h2', text: sec.heading }, undefined, (b) =>
                b.type === 'h2' ? { ...b, text: `${h1Num(si)}、${b.text}` } : b,
              )}
              {sec.blocks.map((b, bi) => {
                let label: string | undefined;
                if (b.type === 'h2') label = h2Num(h2No++);
                else if (b.type === 'figure') label = `图 ${si + 1}-${figNo++}`;
                else if (b.type === 'table') label = `表 ${si + 1}-${tblNo++}`;
                return renderEditable({ kind: 'block', sec: si, idx: bi }, b, label);
              })}
            </section>
          );
        })}

        <div className="hd-date">{dateStr}　　</div>
        <div className="hd-tip">左滑文字块可 AI 改写或手动修改；最终以导出的 DOCX 版式为准</div>
      </div>

      {/* 手动编辑对话框：原块内联编辑器抽成受控 Modal，块在下方正常显示，编辑在弹层进行。
          Esc / 点遮罩关闭由 Modal 的 onOpenChange 同步回 React state。 */}
      {editTarget && (
        <Modal.Root isOpen onOpenChange={(open) => !open && setEditTarget(null)}>
          <Modal.Backdrop>
            <Modal.Container placement="center" size="lg" className={MODAL_CONTAINER_CLASS}>
              <Modal.Dialog data-testid="handout-edit-dialog">
                <Modal.Header>
                  <Modal.Heading>{editHeadline(editTarget, getBlock(editTarget))}</Modal.Heading>
                </Modal.Header>
                <DialogBody>
                  <EditForm
                    block={getBlock(editTarget)}
                    scope={{ original: editingBaseline.current, target: keyOf(editTarget) }}
                    onSave={(b, raw) => {
                      applyEdit(editTarget, b, raw);
                      setEditTarget(null);
                    }}
                    onCancel={() => setEditTarget(null)}
                  />
                </DialogBody>
              </Modal.Dialog>
            </Modal.Container>
          </Modal.Backdrop>
        </Modal.Root>
      )}
    </div>
  );
}

/** 编辑对话框标题：按目标类型给一句提示 */
function editHeadline(t: Target, block: Block | null): string {
  if (t.kind === 'summary') return '编辑课程概述';
  if (t.kind === 'heading') return '编辑章节标题';
  if (block?.type === 'figure') return '编辑图注';
  if (block?.type === 'list') return '编辑列表';
  if (block?.type === 'table') return '编辑表格（仅文字，结构不变）';
  return '编辑段落';
}

/** 单块容器：触摸左滑露操作按钮（pan-y 保证垂直滚动优先），桌面 hover 浮按钮 */
function EditableBlock({
  children,
  anchor,
  hasAi,
  locked,
  swipeOpen,
  onSwipeOpen,
  onSwipeClose,
  onStartEdit,
  onStartAi,
  ask,
}: {
  children: ReactNode;
  /** 块锚点（`sum` / `h{sec}` / `s{sec}b{idx}`）：阅读位置靠它找回，见 handout/readingPos.ts */
  anchor: string;
  hasAi: boolean;
  /** 编辑进行中 / AI 生成中：禁用手势与操作入口 */
  locked: boolean;
  swipeOpen: boolean;
  onSwipeOpen: () => void;
  onSwipeClose: () => void;
  onStartEdit: () => void;
  onStartAi?: () => void;
  /**
   * 划词提问的定位信息。全局浮层（SelectionAsk）靠这几个 data 属性反查
   * 「选中的是哪一块、在讲义什么位置」，不需要把回调层层传上去。
   * 图片块带 time，引用块因此能生成可点击跳转的 [mm:ss]。
   */
  ask?: { label: string; time?: number };
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ x: number; y: number; dragging: boolean; base: number } | null>(null);
  const actionsW = hasAi ? SWIPE_W : 68;

  useEffect(() => {
    const el = contentRef.current;
    if (el) el.style.transform = swipeOpen ? `translateX(${-actionsW}px)` : '';
  }, [swipeOpen, actionsW]);

  return (
    <div className={`hd-swipe${swipeOpen ? ' is-open' : ''}`} data-hd-anchor={anchor}>
      {!locked && (
        <div className="hd-swipe-actions" style={{ width: actionsW }}>
          {hasAi && (
            <button type="button" className="hd-act hd-act-ai" onClick={onStartAi}>
              AI 改写
            </button>
          )}
          <button type="button" className="hd-act hd-act-edit" onClick={onStartEdit}>
            编辑
          </button>
        </div>
      )}
      <div
        ref={contentRef}
        className="hd-swipe-content"
        style={{ touchAction: 'pan-y' }}
        data-askable={ask ? 'handout' : undefined}
        data-ask-label={ask?.label}
        data-ask-time={ask?.time}
        onTouchStart={
          locked
            ? undefined
            : (e) => {
                const t = e.touches[0];
                gesture.current = { x: t.clientX, y: t.clientY, dragging: false, base: swipeOpen ? -actionsW : 0 };
                contentRef.current?.classList.add('is-dragging');
              }
        }
        onTouchMove={
          locked
            ? undefined
            : (e) => {
                const g = gesture.current;
                const el = contentRef.current;
                if (!g || !el) return;
                const t = e.touches[0];
                const dx = t.clientX - g.x;
                const dy = t.clientY - g.y;
                if (!g.dragging) {
                  if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy) * 1.2) g.dragging = true;
                  else if (Math.abs(dy) > 8) {
                    gesture.current = null;
                    el.classList.remove('is-dragging');
                    return;
                  } else return;
                }
                const pos = Math.max(-actionsW, Math.min(0, g.base + dx));
                el.style.transform = `translateX(${pos}px)`;
              }
        }
        onTouchEnd={
          locked
            ? undefined
            : (e) => {
                const g = gesture.current;
                const el = contentRef.current;
                el?.classList.remove('is-dragging');
                if (!g || !el) return;
                gesture.current = null;
                if (!g.dragging) return;
                const pos = Math.max(-actionsW, Math.min(0, g.base + (e.changedTouches[0].clientX - g.x)));
                if (pos < -actionsW * 0.35) {
                  el.style.transform = `translateX(${-actionsW}px)`;
                  onSwipeOpen();
                } else {
                  el.style.transform = '';
                  onSwipeClose();
                }
              }
        }
        onClick={() => swipeOpen && onSwipeClose()}
      >
        {children}
      </div>
      {!locked && (
        <span className="hd-hover-actions">
          {hasAi && (
            <button type="button" className="hd-act hd-act-ai" onClick={onStartAi}>
              AI 改写
            </button>
          )}
          <button type="button" className="hd-act hd-act-edit" onClick={onStartEdit}>
            编辑
          </button>
        </span>
      )}
    </div>
  );
}

/** 只读块渲染（编号 label 由外层按节内顺序计算，与 DOCX 渲染器同规则） */
function BlockBody({
  block,
  label,
  frameUrls,
}: {
  block: Block;
  label?: string;
  frameUrls: Map<number, string>;
}) {
  switch (block.type) {
    case 'lead':
    case 'para':
      return <p className="hd-para">{block.text}</p>;
    case 'note':
      return <p className="hd-note">{block.text}</p>;
    case 'h2':
      // label 为空 = 节标题（编号已由 displayTransform 拼好）；否则为「（一）」级小节标题
      return label === undefined ? (
        <h2 className="hd-h1">{block.text}</h2>
      ) : (
        <p className="hd-h2">
          {label}
          {block.text}
        </p>
      );
    case 'list':
      return (
        <>
          {block.items.map((it, i) => (
            <p key={i} className="hd-para hd-li">
              {block.ordered ? (
                <>
                  <span className="hd-li-marker">{i + 1}. </span>
                  {it}
                </>
              ) : (
                <>● {it}</>
              )}
            </p>
          ))}
        </>
      );
    case 'table':
      return (
        <div className="hd-table-wrap">
          <div className="hd-table-title">
            {label} {block.caption ?? '数据对比'}
          </div>
          <table className="hd-table">
            <thead>
              <tr>
                {block.header.map((h, i) => (
                  <th key={i}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j}>{c}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'figure': {
      const url = frameUrls.get(Math.floor(block.ts));
      return (
        <figure className="hd-figure">
          {url ? (
            <img src={url} alt={block.caption ?? '课程画面'} loading="lazy" decoding="async" />
          ) : (
            <div className="hd-figure-missing">画面不可用</div>
          )}
          <figcaption className="hd-figcaption">
            {label} {block.caption ?? '课程画面'}
          </figcaption>
        </figure>
      );
    }
  }
}

const AI_PRESETS = ['更精简', '更详细', '更口语化', '换个说法'];
type DraftScope = { original: HandoutRow; target: string };

function useHandoutInput(scope: DraftScope, read: () => object | undefined) {
  usePageOriginals(() => {
    const input = read();
    return input ? [{ kind: 'handoutDraft', key: `${scope.original.id}:${scope.target}`, input: { ...scope, ...input } }] : [];
  });
}

function useHandoutBlockDraft(scope: DraftScope, initial: Block, edited: Block, restore: (block: Block) => void) {
  const fileId = isCloudBlob(scope.original.blob) ? scope.original.blob.$file : undefined;
  const { outlineJson, sectionsJson } = scope.original;
  const [hashed, setHashed] = useState<{ outline: string; sections?: string; baseline: string }>();
  const baseline = hashed?.outline === outlineJson && hashed.sections === sectionsJson ? hashed.baseline : undefined;
  useEffect(() => {
    if (!fileId) return;
    let cancelled = false;
    void commandDigest([outlineJson, sectionsJson ?? null]).then(value => {
      if (!cancelled) setHashed({ outline: outlineJson, sections: sectionsJson, baseline: value });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [fileId, outlineJson, sectionsJson]);
  const draft = useEditorDraft('handout', fileId && scope.original.id ? `${scope.original.id}:${scope.target}` : undefined);
  const changed = JSON.stringify(initial) !== JSON.stringify(edited);
  const input = fileId && baseline && changed ? { fileId, baseline, block: edited } : undefined;
  const content = input && validEditorDraftContent('handout', input) ? input : undefined;
  const stored = draft.entry?.confirmed?.content;
  const compatible = baseline && stored && 'fileId' in stored && stored.fileId === fileId && stored.baseline === baseline && stored.block.type === initial.type ? stored.block : undefined;
  const saved = !!compatible && JSON.stringify(compatible) === JSON.stringify(edited);
  usePageOriginals(() => changed && !saved ? [{ kind: 'handoutDraft', key: `${scope.original.id}:${scope.target}`,
    input: { ...scope, block: edited }, save: content && draft.canSaveOnExit ? () => draft.write(content, 'exit-save') : undefined }] : []);
  return <EditorDraftActions draft={draft} original={content} saved={saved} restore={!changed && compatible ? () => restore(compatible) : undefined}
    outdated={!!baseline && !!stored && !compatible} />;
}

/** AI 改写输入面板：预设快捷项 + 自由输入（多行 text-field） */
function AiPanel({
  scope,
  busy,
  onSubmit,
  onClose,
}: {
  scope: DraftScope;
  busy: boolean;
  onSubmit: (instruction: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState('');
  useHandoutInput(scope, () => text ? { instruction: text } : undefined);
  const submit = (v: string) => {
    const t = v.trim();
    if (t && !busy) onSubmit(t);
  };
  return (
    <div className="hd-ai-panel">
      <div className="hd-chips">
        {AI_PRESETS.map((p) => (
          <button key={p} type="button" className="hd-chip" disabled={busy} onClick={() => submit(p)}>
            {p}
          </button>
        ))}
      </div>
      <div className="hd-ai-input">
        <TextArea
          value={text}
          rows={3}
          disabled={busy}
          placeholder="描述想要的改法，如：补一个例子"
          onChange={(e) => setText(e.target.value)}
        />
        <LoadingButton loading={busy} variant="primary" isDisabled={!text.trim()} onPress={() => submit(text)}>
          生成
        </LoadingButton>
        <Button variant="tertiary" isDisabled={busy} onPress={onClose}>
          收起
        </Button>
      </div>
    </div>
  );
}

/** 手动编辑器：按块类型分发到文本 / 列表 / 表格表单。
 *  每个表单自带「取消 / 保存」按钮（落在 .hd-editor-bar 里，mdui 时代用 slot="action" 浮到对话框底部）。 */
type EditActions = { scope: DraftScope; onSave: (block: Block, originalInput: Block) => void; onCancel: () => void };
function EditForm({ block, ...actions }: EditActions & { block: Block | null }) {
  if (!block) return null;
  if (block.type === 'table') return <TableForm block={block} {...actions} />;
  if (block.type === 'list') return <ListForm block={block} {...actions} />;
  return <TextForm block={block} {...actions} />;
}

/** 文本 / 图注块编辑（handout-edit-input 指向这唯一的文本框） */
function TextForm({
  block, scope,
  onSave,
  onCancel,
}: EditActions & { block: Block }) {
  const initial = block.type === 'figure' ? block.caption ?? '' : 'text' in block ? block.text : '';
  const [text, setText] = useState(initial);
  const withText = (value: string): Block => block.type === 'figure' ? { ...block, caption: value } : 'text' in block ? { ...block, text: value } : block;
  const serverDraft = useHandoutBlockDraft(scope, withText(initial), withText(text), value => {
    if (value.type === 'figure') setText(value.caption ?? '');
    else if ('text' in value) setText(value.text);
  });
  const save = () => {
    const t = text.trim();
    if (!t) {
      toast.warning('内容不能为空');
      return;
    }
    onSave(withText(t), withText(text));
  };
  return (
    <>
      {/* testid 挂在外层容器上（不是 TextArea 自己）：e2e 的选择器是
          `[data-testid="handout-edit-input"] textarea`，需要一个「容器 → textarea」的
          层级。mdui 时代是自定义元素 + shadow 里的 textarea，HeroUI 是单元素，
          用一层 div 补回同样的结构，选择器与样式挂点都不变。 */}
      <div data-testid="handout-edit-input">
        <TextArea
          value={text}
          rows={block.type === 'figure' ? 2 : 6}
          onChange={(e) => setText(e.target.value)}
          placeholder={block.type === 'figure' ? '图注' : ''}
        />
      </div>
      {serverDraft}
      <div className="hd-editor-bar">
        <Button variant="tertiary" data-testid="handout-edit-cancel" onPress={onCancel}>
          取消
        </Button>
        <Button variant="primary" data-testid="handout-edit-save" onPress={save}>
          保存
        </Button>
      </div>
    </>
  );
}

function ListForm({
  block, scope,
  onSave,
  onCancel,
}: EditActions & { block: Extract<Block, { type: 'list' }> }) {
  const [items, setItems] = useState<string[]>(block.items);
  const serverDraft = useHandoutBlockDraft(scope, block, { ...block, items }, value => { if (value.type === 'list') setItems(value.items); });
  const save = () => {
    const next = items.map((s) => s.trim()).filter(Boolean);
    if (next.length === 0) {
      toast.warning('至少保留一条内容');
      return;
    }
    onSave({ ...block, items: next }, { ...block, items });
  };
  return (
    <div className="hd-editor">
      {items.map((it, i) => (
        <div key={i} className="hd-list-row">
          <Input
            value={it}
            onChange={(e) => setItems(items.map((x, j) => (j === i ? e.target.value : x)))}
          />
          <Button
            isIconOnly
            variant="tertiary"
            size="sm"
            aria-label="删除条目"
            isDisabled={items.length <= 1}
            onPress={() => setItems(items.filter((_, j) => j !== i))}
          >
            <Sym name="delete" />
          </Button>
        </div>
      ))}
      <Button variant="outline" onPress={() => setItems([...items, ''])}>
        <Sym name="add" />
        添加条目
      </Button>
      {serverDraft}
      <div className="hd-editor-bar">
        <Button variant="tertiary" data-testid="handout-edit-cancel" onPress={onCancel}>
          取消
        </Button>
        <Button variant="primary" data-testid="handout-edit-save" onPress={save}>
          保存
        </Button>
      </div>
    </div>
  );
}

function TableForm({
  block, scope,
  onSave,
  onCancel,
}: EditActions & { block: Extract<Block, { type: 'table' }> }) {
  const [caption, setCaption] = useState(block.caption ?? '');
  const [header, setHeader] = useState<string[]>(block.header);
  const [rows, setRows] = useState<string[][]>(block.rows);
  const raw = { ...block, caption, header, rows };
  const serverDraft = useHandoutBlockDraft(scope, { ...block, caption: block.caption ?? '' }, raw, value => {
    if (value.type === 'table') { setCaption(value.caption ?? ''); setHeader(value.header); setRows(value.rows); }
  });
  const save = () => {
    const h = header.map((s) => s.trim());
    if (h.some((s) => !s)) {
      toast.warning('表头不能为空');
      return;
    }
    onSave({
      ...block,
      caption: caption.trim() || undefined,
      header: h,
      rows: rows.map((r) => r.map((c) => c.trim())),
    }, raw);
  };
  return (
    <div className="hd-editor">
      <div className="hd-field-label">表名</div>
      <Input
        value={caption}
        placeholder="表名（可留空）"
        onChange={(e) => setCaption(e.target.value)}
      />
      <table className="hd-table hd-table-edit">
        <thead>
          <tr>
            {header.map((h, i) => (
              <th key={i}>
                <Input
                  value={h}
                  onChange={(e) => setHeader(header.map((x, j) => (j === i ? e.target.value : x)))}
                />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((c, j) => (
                <td key={j}>
                  <Input
                    value={c}
                    onChange={(e) =>
                      setRows(
                        rows.map((row, ri) => (ri === i ? row.map((x, cj) => (cj === j ? e.target.value : x)) : row)),
                      )
                    }
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {serverDraft}
      <div className="hd-editor-bar">
        <Button variant="tertiary" data-testid="handout-edit-cancel" onPress={onCancel}>
          取消
        </Button>
        <Button variant="primary" data-testid="handout-edit-save" onPress={save}>
          保存
        </Button>
      </div>
    </div>
  );
}
