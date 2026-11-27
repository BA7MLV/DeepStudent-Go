import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TaskModelSelection } from '@wangke/contracts/cloud';
import ModelPicker from './ModelPicker';
import { conversationModelRef, saveConversationModel, taskModelKey, useTaskModel, useTaskModelDefaults, waitForModelSave } from '../store/taskModel';
import { db } from '../store/db';
import { cloud } from '../cloud/state';
import { serverRuntime, isCurrentServerRuntime } from '../client/bootstrap';
import { toast } from '../ui';
import { readConversationSession } from '../store/conversationProducts';

type Props = { sessionId: number | string | null; botDraft?: string; onClose?: () => void; draftSubmitting?: boolean };
const noModel = { providerId: '', model: '' };

export default function TaskModelPicker(props: Props) {
  const selectionKey = taskModelKey(props.sessionId, props.botDraft);
  return <TaskModelPickerScope key={selectionKey} selectionKey={selectionKey} {...props} />;
}

function TaskModelPickerScope({ sessionId, botDraft, onClose, draftSubmitting, selectionKey }: Props & { selectionKey: string }) {
  const { t } = useTranslation('settings');
  const choice = useTaskModel(s => s.choices[selectionKey]);
  const set = useTaskModel(s => s.set);
  const defaults = useTaskModelDefaults(s => s.defaults);
  const purpose = typeof sessionId === 'string' || botDraft !== undefined ? 'bot' : 'chat';
  const [sessionDefault, setSessionDefault] = useState<TaskModelSelection | null>(null);
  const [readState, setReadState] = useState<'loading' | 'ready' | 'error'>(sessionId === null ? 'ready' : 'loading');
  const [saving, setSaving] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (sessionId === null) return;
    let current = true;
    const owner = cloud.userId, database = db;
    const valid = () => current && owner === cloud.userId && database === db;
    const read = async () => {
      await waitForModelSave(sessionId)?.catch(() => {});
      if (typeof sessionId === 'number') return (await readConversationSession(sessionId))?.defaultModel ?? null;
      const runtime = await serverRuntime(owner);
      const result = await runtime.delegation({ action: 'bot.read', threadId: sessionId });
      if (!isCurrentServerRuntime(runtime) || runtime.signal.aborted) throw new Error('client_account_changed');
      return (result as { defaultModel: TaskModelSelection | null }).defaultModel;
    };
    void read().then(value => { if (valid()) { setSessionDefault(value); setReadState('ready'); } }, () => { if (valid()) setReadState('error'); });
    return () => { current = false; };
  }, [selectionKey, sessionId, revision]);
  const saveDefault = async (value: TaskModelSelection | null) => {
    if (sessionId == null) { if (!draftSubmitting) set(selectionKey, value ?? undefined); return; }
    if (readState !== 'ready' || saving || waitForModelSave(sessionId)) return;
    const owner = cloud.userId, database = db;
    setSaving(true);
    try {
      await saveConversationModel(sessionId, sessionDefault, value);
      if (owner !== cloud.userId || database !== db) return;
      setSessionDefault(value);
    } catch {
      if (owner === cloud.userId && database === db) {
        toast.error(t('modelPicker.sessionSaveFailed'));
        setReadState('loading'); refresh(value => value + 1);
      }
    }
    finally { setSaving(false); }
  };
  const selection = sessionId == null ? choice ?? null : sessionDefault;
  const main = conversationModelRef(defaults, cloud.userId, purpose, null);
  const effective = readState === 'ready' ? conversationModelRef(defaults, cloud.userId, purpose, selection) : undefined;
  const status = t(readState === 'loading' || !defaults && readState === 'ready' ? 'modelPicker.defaultLoading' : 'modelPicker.defaultUnavailable');
  return <div className="flex flex-wrap items-center gap-1" data-testid="task-model-selection">
    <ModelPicker slot="chat" field="llmModel" variant="chip" showThinking onClose={onClose} value={effective ?? noModel}
      onOpen={() => { if (sessionId !== null && !saving) { setReadState('loading'); refresh(value => value + 1); } }}
      onChange={({ providerId, model }) => void saveDefault({ modelRef: { providerId, model } })}
      inherit={{ active: readState === 'ready' && !selection, label: t('modelPicker.followMain'), model: main, status, select: () => void saveDefault(null) }}
      selectionDisabled={readState !== 'ready' || saving || draftSubmitting}
      selectionStatus={saving ? t('modelPicker.savingSession') : readState !== 'ready' || !effective ? status : undefined} />
  </div>;
}
