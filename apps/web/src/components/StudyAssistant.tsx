import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react';
import { Button, cn, Disclosure, Tabs } from '@heroui/react';
import { Sym } from '../ui';
import { useTranslation } from 'react-i18next';
import { useAssistantPosition } from './useAssistantPosition';
import { ASSISTANT_RESIZE_EDGES } from './assistantGeometry';
import './study-assistant.css';

export type StudyPanelKey = 'subs' | 'chat' | 'dm' | 'cards' | 'plugins';
export const STUDY_PANEL_KEYS: readonly StudyPanelKey[] = ['subs', 'chat', 'dm', 'cards', 'plugins'];

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeTab: StudyPanelKey;
  onTabChange: (key: StudyPanelKey) => void;
  panelKeys: readonly StudyPanelKey[];
  panels: Partial<Record<StudyPanelKey, ReactNode>>;
}

/** 非模态的学习工具箱：收起只隐藏，字幕订阅、生成任务和输入草稿继续保留。 */
export default function StudyAssistant({ open, onOpenChange, activeTab, onTabChange, panelKeys, panels }: Props) {
  const { t } = useTranslation('interface');
  const { boundsRef, assistantRef, suppressToggle } = useAssistantPosition(open);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const tabDirection = useRef(1);
  const pendingFocus = useRef<'trigger' | 'panel' | null>(null);
  const changeOpen = (expanded: boolean) => {
    pendingFocus.current = expanded ? 'panel' : 'trigger';
    const panel = contentRef.current;
    const trigger = triggerRef.current;
    if (expanded && panel && trigger) {
      const anchor = trigger.getBoundingClientRect();
      const css = getComputedStyle(panel);
      const x = Math.max(0, Math.min(parseFloat(css.width), anchor.width / 2 - parseFloat(css.left)));
      const y = Math.max(0, Math.min(parseFloat(css.height), anchor.height / 2 - parseFloat(css.top)));
      if (Number.isFinite(x) && Number.isFinite(y)) panel.style.setProperty('--assistant-origin', `${x}px ${y}px`);
      panel.style.setProperty('--assistant-offset', parseFloat(css.top) < 0 ? 'var(--motion-menu-offset)' : 'calc(-1 * var(--motion-menu-offset))');
    }
    onOpenChange(expanded);
  };
  useLayoutEffect(() => {
    if (pendingFocus.current === (open ? 'panel' : 'trigger')) {
      (open ? bodyRef : triggerRef).current?.focus({ preventScroll: true });
    }
    pendingFocus.current = null;
  }, [open]);
  return (
    <div ref={boundsRef} className="study-assistant-viewport">
      <Disclosure ref={assistantRef} className="study-assistant" isExpanded={open}
        onExpandedChange={(expanded) => { if (!suppressToggle.current) changeOpen(expanded); }}>
        <Disclosure.Content ref={contentRef as Ref<HTMLDivElement>} className={cn('study-assistant__content t-dropdown', open ? 'is-open' : 'is-closing')}
          inert={!open} data-testid="study-assistant-panel">
          <div ref={bodyRef} className="study-assistant__body" tabIndex={-1}>
            <div className="study-assistant__header">
              <div className="study-assistant__drag-handle" data-assistant-drag-handle
                data-testid="study-assistant-drag-handle" title={t('assistant.drag')}>
                <Sym name="drag_indicator" />
                <span>{t('assistant.title')}</span>
              </div>
              <Button isIconOnly variant="tertiary" size="sm" data-testid="study-assistant-close"
                aria-label={t('assistant.close')} onPress={() => changeOpen(false)}>
                <Sym name="keyboard_arrow_down" />
              </Button>
            </div>
            <Tabs className="panel-tabs" variant="secondary" align="start" selectedKey={activeTab}
              onSelectionChange={(key) => {
                if (!panelKeys.includes(key as StudyPanelKey)) return;
                tabDirection.current = panelKeys.indexOf(key as StudyPanelKey) < panelKeys.indexOf(activeTab) ? -1 : 1;
                onTabChange(key as StudyPanelKey);
              }} data-testid="panel-tabs">
              <Tabs.ListContainer>
                <Tabs.List aria-label={t('assistant.panels')}>
                  {panelKeys.map((key) => (
                    <Tabs.Tab key={key} id={key} data-testid={`panel-tab-${key}`}><Tabs.Indicator />{t(`assistant.${key}`)}</Tabs.Tab>
                  ))}
                </Tabs.List>
              </Tabs.ListContainer>
              <div className="study-assistant__panels" style={{ ['--tab-offset' as string]: `calc(${tabDirection.current} * var(--motion-page-offset))` }}>
                {panelKeys.map((key) => (
                  <Tabs.Panel key={key} id={key} shouldForceMount hidden={activeTab !== key}
                    inert={activeTab !== key} data-testid={`panel-slot-${key}`}>
                    {panels[key]}
                  </Tabs.Panel>
                ))}
              </div>
            </Tabs>
          </div>
          {ASSISTANT_RESIZE_EDGES.map((edge) => (
            <Button key={edge} isIconOnly variant="tertiary"
              className="study-assistant__resize-edge" data-assistant-resize-handle={edge}
              data-testid={`study-assistant-resize-${edge}`} excludeFromTabOrder={edge.length > 1}
              aria-label={t('assistant.resize', { edge: t(`assistant.edges.${edge}`) })}
              aria-description={t('assistant.resizeHelp')} />
          ))}
        </Disclosure.Content>
        <Disclosure.Heading className="study-assistant__heading" hidden={open}>
          <Button ref={triggerRef} slot="trigger" variant="primary" className="study-assistant__trigger"
            data-assistant-drag-handle aria-description={t('assistant.move')}
            data-testid="study-assistant-toggle" aria-label={t('assistant.open')}>
            <Sym name="neurology" />
            <span className="study-assistant__trigger-label">{t('assistant.title')}</span>
          </Button>
        </Disclosure.Heading>
      </Disclosure>
    </div>
  );
}
