import { serverClient } from '../api/serverClient';

export type DeliveryPreviewKind = 'text' | 'markdown' | 'html' | 'docx' | 'pptx' | 'legacy';

export type DeliveryFileSource = { fileId: string } | { projectId: string; path: string };

export interface DeliveryPreviewFile {
  name: string;
  source: DeliveryFileSource;
  kind: DeliveryPreviewKind;
  size?: number;
}

export const HTML_FILE_PREVIEW_PATH = '/html-file-preview';

export function deliveryFileUrl(source: DeliveryFileSource): string {
  return 'fileId' in source ? serverClient.fileDownloadUrl(source.fileId) : serverClient.projectDownloadUrl(source.projectId, source.path);
}

export function htmlFilePreviewHref({ name, source }: Pick<DeliveryPreviewFile, 'name' | 'source'>): string {
  const query = new URLSearchParams({ name });
  if ('fileId' in source) query.set('file', source.fileId);
  else {
    query.set('project', source.projectId);
    query.set('path', source.path);
  }
  return `#${HTML_FILE_PREVIEW_PATH}?${query}`;
}

export function readHtmlFilePreview(query: URLSearchParams): DeliveryPreviewFile | undefined {
  const name = query.get('name')?.trim();
  const fileId = query.get('file');
  const projectId = query.get('project');
  const path = query.get('path');
  // 只接受文件引用，由现有 API 鉴权，不从链接读取请求地址。
  const validId = /^[a-z0-9_-]{1,128}$/i;
  if (!name || name.length > 255) return;
  if (fileId && validId.test(fileId) && projectId === null && path === null) return { name, source: { fileId }, kind: 'html' };
  if (fileId === null && projectId && validId.test(projectId) && path?.trim()) return { name, source: { projectId, path }, kind: 'html' };
}

export const isHtmlFileName = (name: string) => /\.html?$/i.test(name);

export function deliveryPreviewKind(name: string, mime = ''): DeliveryPreviewKind | undefined {
  if (/\.(doc|ppt)$/i.test(name) || /^(application\/msword|application\/vnd\.ms-powerpoint)$/i.test(mime)) return 'legacy';
  if (/\.docx$/i.test(name) || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  if (/\.pptx$/i.test(name) || mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') return 'pptx';
  if (isHtmlFileName(name) || /^text\/html\b/i.test(mime)) return 'html';
  if (/\.(md|markdown)$/i.test(name) || /^text\/markdown\b/i.test(mime)) return 'markdown';
  if (/\.(txt|csv|tsv|json|log|ya?ml)$/i.test(name) || /^text\//i.test(mime)) return 'text';
}
