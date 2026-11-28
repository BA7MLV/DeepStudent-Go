import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Button } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import type { FileUploadSession } from '@wangke/contracts/file-upload-sessions';
import { serverClient } from '../api/serverClient';
import { accountLifecycle, type AccountLifetime } from '../client/account-lifecycle';
import { uploadSessionReader, uploadSessionWriter, verifyUploadSource } from '../client/file-upload-sessions';
import { SectionCard } from '../ui';
import { formatSize } from '../utils/format';

export function FileUploadSessions() {
  const { t } = useTranslation('settings');
  const [lifetime, setLifetime] = useState<AccountLifetime>();
  useEffect(() => lifetime?.own(() => setLifetime(undefined)), [lifetime]);
  const open = !!lifetime?.current();
  return <SectionCard title={t('fileUploads.title')} testId="file-upload-sessions" actions={
    <Button size="sm" variant="secondary" aria-expanded={open}
      onPress={() => setLifetime(open ? undefined : accountLifecycle.current())}>
      {t(open ? 'fileUploads.close' : 'fileUploads.open')}
    </Button>
  }>
    {open && lifetime ? <UploadPanel lifetime={lifetime} /> : null}
  </SectionCard>;
}

type Phase = 'reading' | 'verifying' | 'uploading' | 'publishing';
type Selection = { id: string; fresh: boolean };

function UploadPanel({ lifetime }: { lifetime: AccountLifetime }) {
  const { t, i18n } = useTranslation('settings');
  const [result, setResult] = useState<{ sessions: FileUploadSession[]; maxBytes: number }>();
  const [selection, setSelection] = useState<Selection>();
  const [sourceFile, setSourceFile] = useState<File>();
  const [phase, setPhase] = useState<Phase>();
  const [failure, setFailure] = useState('');
  const active = useRef<AbortController | undefined>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const current = selection && result?.sessions.find(row => row.id === selection.id);

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    setPhase('reading');
    const stop = () => active.current?.abort();
    const park = () => {
      stop(); active.current = undefined;
      setResult(undefined); setSelection(undefined); setSourceFile(undefined); setPhase(undefined); setFailure('');
    };
    const disconnected = () => {
      if (!active.current) return;
      stop(); active.current = undefined;
      setSourceFile(undefined); setPhase(undefined); setFailure('paused');
    };
    window.addEventListener('pagehide', park);
    window.addEventListener('offline', disconnected);
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);
    void uploadSessionReader(lifetime, signal).list().then(setResult, () => {
      if (!signal.aborted) setFailure('request');
    }).finally(() => {
      if (!signal.aborted && active.current === controller) { active.current = undefined; setPhase(undefined); }
    });
    return () => { stop(); window.removeEventListener('pagehide', park); window.removeEventListener('offline', disconnected); };
  }, [lifetime]);

  function run(next: Phase, action: (signal: AbortSignal) => Promise<void>) {
    if (active.current || !lifetime.current()) return;
    const controller = new AbortController();
    active.current = controller;
    const signal = AbortSignal.any([controller.signal, lifetime.signal]);
    setFailure('');
    setPhase(next);
    void action(signal).catch(error => {
      if (!signal.aborted) setFailure(error instanceof Error ? error.message : 'request');
    }).finally(() => {
      if (active.current !== controller) return;
      active.current = undefined;
      if (!signal.aborted) setPhase(undefined);
    });
  }
  function show(row: FileUploadSession) {
    setResult(old => old && { ...old, sessions: [row, ...old.sessions.filter(item => item.id !== row.id)].slice(0, 24) });
  }
  function pick(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    setSourceFile(file);
    setFailure('');
  }
  function transfer() {
    if (!result || !selection || !sourceFile) return;
    const file = sourceFile;
    run('verifying', async signal => {
      if (input.current) input.current.value = '';
      setSourceFile(undefined);
      const writer = uploadSessionWriter(lifetime, signal);
      const reader = uploadSessionReader(lifetime, signal);
      const original = await verifyUploadSource(file, result.maxBytes, writer.check);
      const row = selection.fresh ? await writer.create(selection.id, original) : await reader.get(selection.id);
      writer.check();
      show(row);
      setSelection({ id: row.id, fresh: false });
      setPhase('uploading');
      await writer.send(row, file, original, show);
    });
  }
  function publish(row: FileUploadSession) {
    run('publishing', async signal => {
      const writer = uploadSessionWriter(lifetime, signal);
      show(await writer.finalize(row));
    });
  }
  const waiting = !!phase;
  const errorKey = failure === 'upload_source_changed' ? 'mismatch'
    : failure === 'records_generation_changed' ? 'stale'
    : failure === 'file_too_large_or_invalid' ? 'size'
    : failure === 'upload_session_limit' ? 'limit'
    : failure === 'upload_session_expired' ? 'expired' : 'request';

  return <div className="grid gap-3">
    <p className="text-sm text-muted">{t('fileUploads.hint')}</p>
    {result ? <p className="text-xs text-muted">{t('fileUploads.bounds', { size: formatSize(result.maxBytes) })}</p> : null}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="secondary" isDisabled={waiting} onPress={() => run('reading', async signal => {
        setResult(await uploadSessionReader(lifetime, signal).list());
      })}>{t('fileUploads.refresh')}</Button>
      <Button size="sm" variant="secondary" isDisabled={waiting || !result}
        onPress={() => { setSelection({ id: crypto.randomUUID(), fresh: true }); setSourceFile(undefined); setFailure(''); }}>
        {t('fileUploads.new')}
      </Button>
      {phase === 'verifying' || phase === 'uploading' || phase === 'publishing' ?
        <Button size="sm" variant="secondary" onPress={() => {
          active.current?.abort(); active.current = undefined; setPhase(undefined); setSourceFile(undefined); setFailure('paused');
        }}>{t('fileUploads.pause')}</Button> : null}
    </div>
    {selection && (selection.fresh || current?.status === 'open' && current.offset < current.sizeBytes) ?
      <form key={selection.id} className="grid gap-2" onSubmit={event => { event.preventDefault(); transfer(); }}>
        <label className="grid gap-2 text-sm">
          {t(selection.fresh ? 'fileUploads.choose' : 'fileUploads.reselect', { name: current?.name })}
          <input ref={input} className="w-full min-w-0 text-sm" type="file" disabled={waiting} onChange={pick} data-testid="file-upload-source" />
        </label>
        <div><Button type="submit" size="sm" variant="primary" isDisabled={!sourceFile || waiting}>
          {t(selection.fresh ? 'fileUploads.start' : 'fileUploads.resume')}
        </Button></div>
      </form> : null}
    {phase ? <p className="text-sm text-muted" role="status">{t(`fileUploads.phase.${phase}`)}</p> : null}
    {failure ? <p className="text-sm text-warning" role={failure === 'paused' ? 'status' : 'alert'}>
      {t(failure === 'paused' ? 'fileUploads.paused' : `fileUploads.error.${errorKey}`)}
    </p> : null}
    {result?.sessions.length ? <ul className="grid gap-2">
      {result.sessions.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm" data-testid="file-upload-row">
        <div className="min-w-0">
          <strong className="break-all">{row.name}</strong>
          <p className="text-muted" data-testid="file-upload-progress" data-offset={row.offset}>
            {row.status === 'open' ? t('fileUploads.progress', { received: formatSize(row.offset), size: formatSize(row.sizeBytes), expiry: new Date(row.expiresAt).toLocaleString(i18n.language) }) : t(row.status === 'completed' && !row.fileAvailable ? 'fileUploads.status.removed' : `fileUploads.status.${row.status}`)}
          </p>
        </div>
        {row.status === 'open' ? row.offset === row.sizeBytes
          ? <Button size="sm" variant="secondary" isDisabled={waiting} onPress={() => publish(row)}>{t('fileUploads.publish')}</Button>
          : <Button size="sm" variant="secondary" isDisabled={waiting} onPress={() => {
            setSelection({ id: row.id, fresh: false }); setSourceFile(undefined); setFailure('');
          }}>{t('fileUploads.selectResume')}</Button>
          : row.status === 'completed' && row.fileId && row.fileAvailable ?
            <a className="text-accent underline" href={serverClient.fileDownloadUrl(row.fileId)}>{t('fileUploads.download')}</a> : null}
      </li>)}
    </ul> : result ? <p className="text-xs text-muted">{t('fileUploads.empty')}</p> : null}
  </div>;
}
