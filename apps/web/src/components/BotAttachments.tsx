import { useEffect, useRef, useState } from 'react';
import { Button, Spinner } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import type { BotAttachment } from '@wangke/contracts';
import { attachmentSize } from '../chat/attachments';
import { Sym } from '../ui';
import ImagePreview from './ImagePreview';
import { captureImagePreviewPress, type ImagePreviewSource } from './imagePreviewSource';
import ImageGallery from './ImageGallery';
import AttachmentUploadStatus from './AttachmentUploadStatus';
import ImageCropButton from './ImageCropButton';
import './chat-attachments.css';
import { acquireBotImage } from './botImageCache';
import { deliveryFileUrl, deliveryPreviewKind, type DeliveryFileSource, type DeliveryPreviewFile } from './deliveryPreviewFile';

export interface BotDraftFile {
  id: string;
  file: File;
  uploaded?: BotAttachment;
  error?: string;
  editing?: boolean;
}

const nameOf = (file: BotAttachment) => file.originalName || file.name || '附件';
const isImage = (file: BotAttachment) => /^image\/(png|jpeg|webp|gif)$/.test(file.mimeType ?? '') || /\.(png|jpe?g|webp|gif)$/i.test(nameOf(file));
const sourceOf = (file: BotAttachment, projectId?: string): DeliveryFileSource | undefined => projectId
  ? file.projectId === projectId && file.projectPath ? { projectId, path: file.projectPath } : undefined
  : file.fileId ? { fileId: file.fileId } : undefined;
const urlOf = (file: BotAttachment, projectId?: string) => {
  const source = sourceOf(file, projectId);
  return source && deliveryFileUrl(source);
};

/** Authenticated blob URLs also work for project downloads (application/octet-stream). */
function useAttachmentImage(url?: string, local?: File) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ url?: string; local?: File; attempt: number; source?: string; failed?: boolean }>();
  const current = result?.url === url && result?.local === local && result?.attempt === attempt ? result : undefined;
  const setFailed = () => setResult({ url, local, attempt, failed: true });
  useEffect(() => {
    const controller = new AbortController();
    let objectUrl = '';
    let release: (() => void) | undefined;
    setResult(undefined);
    const show = (source: string) => setResult({ url, local, attempt, source });
    const fail = () => setResult({ url, local, attempt, failed: true });
    const load = async () => {
      if (local) {
        objectUrl = URL.createObjectURL(local);
        show(objectUrl);
      }
      else {
        if (!url) throw new Error('file_not_found');
        const handle = acquireBotImage(url);
        const denied = () => { if (!controller.signal.aborted) fail(); };
        handle.signal.addEventListener('abort', denied, { once: true });
        release = () => { handle.signal.removeEventListener('abort', denied); handle.release(); };
        const source = await handle.promise;
        if (!controller.signal.aborted && !handle.signal.aborted) show(source);
      }
    };
    void load().catch(() => { if (!controller.signal.aborted) fail(); });
    return () => { controller.abort(); release?.(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [url, local, attempt]);
  return { source: current?.source, failed: current?.failed, attempt, setFailed, retry: () => setAttempt(value => value + 1) };
}

type ImageItem = { name: string; url?: string; local?: File };

/** Decorative cards share demand downloads with the full viewer. */
function AttachmentImageCard({ url }: { url?: string }) {
  const { source, failed, setFailed } = useAttachmentImage(url);
  return source && !failed ? <img src={source} alt="" decoding="async" onError={setFailed} /> : null;
}

function AttachmentImage({ name, url, local, draft = false, images }: ImageItem & { draft?: boolean; images?: ImageItem[] }) {
  const { source, failed, setFailed, retry } = useAttachmentImage(url, local);
  const [open, setOpen] = useState(false);
  const [present, setPresent] = useState(false);
  const motionSource = useRef<ImagePreviewSource | null>(null);
  const stacked = !!images && images.length > 1;
  return <>
    <Button variant="ghost" className={draft ? 'chat-image chat-image--draft' : 'chat-image'} aria-label={stacked ? `查看 ${images.length} 张图片` : `预览图片 ${name}`}
      onPress={event => { if (failed && !stacked) retry(); else { motionSource.current = captureImagePreviewPress(event, '0'); setPresent(true); setOpen(true); } }}>
      {failed ? <span role="status">图片加载失败，点击重试</span> : source ? <img src={source} alt={name} decoding="async" onError={setFailed} /> : <Spinner size="sm" aria-label="图片加载中" />}
    </Button>
    {present && <AttachmentImageViewer images={images ?? [{ name, url, local }]} open={open} onOpenChange={setOpen}
      motionSource={motionSource.current} onAfterClose={() => { setPresent(false); motionSource.current = null; }} />}
  </>;
}

type ViewerMotion = { open: boolean; onOpenChange: (open: boolean) => void; motionSource: ImagePreviewSource | null; onAfterClose: () => void };
function AttachmentImageViewer({ images, ...motion }: ViewerMotion & { images: ImageItem[] }) {
  const [index, setIndex] = useState(0);
  const selected = Math.min(index, images.length - 1);
  return <AttachmentImagePreview image={images[selected]} {...motion}
    navigation={{ index: selected, total: images.length, onChange: setIndex }} />;
}

function AttachmentImagePreview({ image: { name, url, local }, open, onOpenChange, motionSource, onAfterClose, navigation }: ViewerMotion & {
  image: ImageItem; navigation: { index: number; total: number; onChange: (index: number) => void };
}) {
  const { source, failed, attempt, setFailed, retry } = useAttachmentImage(url, local);
  return <ImagePreview isOpen={open} onOpenChange={onOpenChange} onAfterClose={onAfterClose} motionSource={motionSource} motionKey={String(navigation.index)}
      title={name} contentKey={`${navigation.index}:${url}:${attempt}`} testId="bot-image-viewer"
      navigation={navigation}
      content={source && !failed ? { kind: 'image', src: source, onError: setFailed } : undefined}
      status={failed ? <Button variant="tertiary" onPress={retry}>图片加载失败，重试</Button> : <Spinner aria-label="图片加载中" />}
      onDownload={source ? () => { const link = document.createElement('a'); link.href = source; link.download = name; link.click(); } : undefined} />
}

export function BotMessageAttachments({ files, projectId, compact = false, onPreview }: {
  files: BotAttachment[]; projectId?: string; compact?: boolean;
  onPreview?: (file: DeliveryPreviewFile, trigger: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  // Only consecutive images belong to an album; keep other attachments in order.
  const groups: BotAttachment[][] = [];
  for (const file of files) {
    const previous = groups.at(-1);
    if (isImage(file) && previous && isImage(previous[0])) previous.push(file);
    else groups.push([file]);
  }
  return <div className={`chat-attachments bot-message-attachments${compact ? ' chat-attachments--compact' : ''}`} data-testid="bot-message-attachments">
    {groups.map((group, index) => {
      const file = group[0];
      const name = nameOf(file), source = sourceOf(file, projectId), url = source && deliveryFileUrl(source);
      const kind = onPreview && source ? deliveryPreviewKind(name, file.mimeType) : undefined;
      return isImage(file) ? <ImageGallery count={group.length} key={`${file.fileId ?? file.projectPath ?? 'image'}:${index}`}
        cards={group.slice(1, 3).map((item, depth) => <AttachmentImageCard key={`${item.fileId ?? item.projectPath}:${depth}`} url={urlOf(item, projectId)} />)}>
        <AttachmentImage name={name} url={url} images={group.map(item => ({ name: nameOf(item), url: urlOf(item, projectId) }))} />
      </ImageGallery>
        : <div className="imsg-bubble imsg-bubble--file" data-preview={kind || undefined} key={index}>
          <span className="imsg-file__icon" aria-hidden="true"><Sym name="description" /></span>
          {kind && source ? <button type="button" className="imsg-file__name imsg-file__preview" title={name} aria-label={t('chatAttachment.preview', { name })}
            onClick={event => onPreview?.({ name, source, kind, size: file.sizeBytes }, event.currentTarget)}>{name}</button>
            : url ? <a className="imsg-file__name" href={url} download>{name}</a> : <span className="imsg-file__name">{name}</span>}
          <span className="imsg-file__size">{file.sizeBytes === undefined ? '' : attachmentSize(file.sizeBytes)}</span>
          {kind && url && <a className="imsg-file__download" href={url} download aria-label={t('chatAttachment.downloadNamed', { name })} title={t('chatAttachment.download')}><Sym name="download" /></a>}
        </div>;
    })}
  </div>;
}

export function BotAttachmentDraft({ files, sending, onRemove, onRetry, onReplace }: { files: BotDraftFile[]; sending: boolean; onRemove: (id: string) => void; onRetry: (id: string) => void; onReplace: (id: string, file: File) => Promise<void> }) {
  return <div className="chat-attachments" data-testid="chat-attachment-draft" aria-label="待发送附件">
    {files.map(item => isImage({ originalName: item.file.name, mimeType: item.file.type }) ? <div key={item.id} className="chat-image-draft" data-testid="chat-attachment" data-state={item.error ? 'error' : item.uploaded && !item.editing ? 'ready' : 'loading'}>
      <AttachmentImage name={item.file.name} local={item.file} draft />
      {(!item.uploaded || item.error) && <AttachmentUploadStatus label="图片上传中" error={item.error} onRetry={() => onRetry(item.id)} />}
      <div className="chat-image-draft__actions">
        <ImageCropButton file={item.file} isDisabled={sending || !item.uploaded || !!item.error || item.editing} onSave={file => onReplace(item.id, file)} />
        <Button isIconOnly size="sm" variant="secondary" className="chat-image-draft__remove" aria-label={`移除附件 ${item.file.name}`} isDisabled={sending || item.editing} onPress={() => onRemove(item.id)}><Sym name="close" /></Button>
      </div>
    </div> : <div key={item.id} className="chat-attachments__item" data-testid="chat-attachment" data-state={item.error ? 'error' : item.uploaded ? 'ready' : 'loading'}>
      {!item.uploaded && !item.error ? <Spinner size="sm" aria-label="附件上传中" /> : <Sym name="description" />}
      <span className="chat-attachments__info"><span>{item.file.name}</span><small>{attachmentSize(item.file.size)} · {item.error ? '上传失败' : item.uploaded ? '待发送' : '上传中'}</small>{item.error && <span role="alert" className="chat-attachments__error">{item.error}</span>}</span>
      {item.error && <Button size="sm" variant="tertiary" isDisabled={sending} onPress={() => onRetry(item.id)}>重试</Button>}
      <Button isIconOnly size="sm" variant="tertiary" aria-label={`移除附件 ${item.file.name}`} isDisabled={sending} onPress={() => onRemove(item.id)}><Sym name="close" /></Button>
    </div>)}
  </div>;
}
