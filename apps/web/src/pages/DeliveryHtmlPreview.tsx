import { useEffect } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { DeliveryDownloadLink, DeliveryPreviewBody } from '../components/DeliveryPreview';
import { deliveryFileUrl, readHtmlFilePreview } from '../components/deliveryPreviewFile';

export function DeliveryHtmlPreview() {
  const [query] = useSearchParams();
  const { t } = useTranslation();
  const file = readHtmlFilePreview(query);
  const label = t('deliveryPreview.htmlTitle');
  const title = file ? `${file.name} · ${label}` : label;
  useEffect(() => {
    const previousTitle = document.title;
    document.title = title;
    return () => { document.title = previousTitle; };
  }, [title]);

  if (!file) return <main className="delivery-preview" aria-label={label}>
    <p className="delivery-preview__notice" role="alert">{t('deliveryPreview.invalidHtmlLink')}</p>
  </main>;

  const url = deliveryFileUrl(file.source);
  return <main className="delivery-preview" aria-label={label} data-testid="delivery-html-preview-page">
    <header className="delivery-preview__header">
      <div className="delivery-preview__heading"><span>{label}</span><h1 title={file.name}>{file.name}</h1></div>
      <DeliveryDownloadLink url={url} />
    </header>
    <DeliveryPreviewBody key={url} file={file} url={url} allowInteraction />
  </main>;
}
