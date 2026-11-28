import { useMemo } from 'react';
import { sanitizeWidgetPreview } from '../harness/widgetStaticPreview';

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
