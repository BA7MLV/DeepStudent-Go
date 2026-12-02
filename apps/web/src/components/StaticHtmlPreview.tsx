import { useId, useMemo, useState } from 'react';
import { Button } from '@heroui/react';
import { useTranslation } from 'react-i18next';
import { sanitizeWidgetPreview } from '../harness/widgetStaticPreview';
import './static-html-preview.css';

function previewDocument(source: string) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html{overflow-wrap:anywhere}body{margin:12px;font:1rem/1.55 system-ui,sans-serif}img,svg,video{max-width:100%;height:auto}pre{overflow:auto}</style>
</head><body>${sanitizeWidgetPreview(source)}</body></html>`;
}

export function StaticHtmlPreview({ source, title, className }: { source: string; title: string; className: string }) {
  const srcDoc = useMemo(() => previewDocument(source), [source]);
  return <iframe className={className} title={title} sandbox="" referrerPolicy="no-referrer" srcDoc={srcDoc} />;
}

const INTERACTIVE_SANDBOX = 'allow-scripts';
const INTERACTIVE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'";
const INTERACTIVE_HEAD = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${INTERACTIVE_CSP}"><meta name="referrer" content="no-referrer">`;
const escapeAttribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
// Keep an ordinary external link from replacing the preview with a browser error page.
// The outer frame's policy, not this listener, is the navigation boundary.
const KEEP_PREVIEW_OPEN = `<script>(() => {
  function keepPreviewOpen(event) {
    const link = event.composedPath().find(node => node.localName === 'a' || node.localName === 'area');
    const href = link?.getAttribute('href') ?? link?.getAttribute('xlink:href');
    if (href != null && !href.trim().startsWith('#')) event.preventDefault();
  }
  addEventListener('click', keepPreviewOpen, true);
  addEventListener('auxclick', keepPreviewOpen, true);
})();</script>`;

function framedInteractiveDocument(source: string, title: string) {
  // Install policy before parsing author markup. Keep the full document for scripts and styles that depend on its structure.
  const document = `<!doctype html>${INTERACTIVE_HEAD}${KEEP_PREVIEW_OPEN}${source.replace(/^\s*<!doctype\s+[^>]*>/i, '')}`;
  // The fixed shell's frame-src also governs navigation of its child. A policy
  // only in the author document would not stop that document replacing itself.
  return `<!doctype html><html><head>${INTERACTIVE_HEAD}<style>html,body{width:100%;height:100%;margin:0}iframe{display:block;width:100%;height:100%;border:0}</style></head><body><iframe title="${escapeAttribute(title)}" sandbox="${INTERACTIVE_SANDBOX}" referrerpolicy="no-referrer" srcdoc="${escapeAttribute(document)}"></iframe></body></html>`;
}

function InteractiveHtmlFrame({ source, title, className }: { source: string; title: string; className: string }) {
  const srcDoc = useMemo(() => framedInteractiveDocument(source, title), [source, title]);
  // No same-origin permission or bridge to the application in either frame.
  return <iframe className={className} title={title} sandbox={INTERACTIVE_SANDBOX} referrerPolicy="no-referrer" srcDoc={srcDoc} />;
}

export function HtmlPreviewWithInteraction({ source, title, className }: { source: string; title: string; className: string }) {
  const { t } = useTranslation();
  const [interactive, setInteractive] = useState(false);
  const hint = useId();
  return <>
    <div className="html-preview-controls">
      <Button size="sm" variant="secondary" aria-describedby={hint} onPress={() => setInteractive(value => !value)}>
        {t(interactive ? 'deliveryPreview.disableInteraction' : 'deliveryPreview.enableInteraction')}
      </Button>
      <span id={hint} role="status">{t(interactive ? 'deliveryPreview.interactiveHint' : 'deliveryPreview.staticHint')}</span>
    </div>
    {interactive ? <InteractiveHtmlFrame source={source} title={title} className={className} />
      : <StaticHtmlPreview source={source} title={title} className={className} />}
  </>;
}
