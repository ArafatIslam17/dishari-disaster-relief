/**
 * The Observer's SOS button, always on screen in the dashboard. It stays tiny in the main bundle:
 * the form loads on first press. It also sends reports that were queued without a connection, as
 * soon as the connection returns, and then uploads the photos and videos picked for them.
 */
import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Siren } from 'lucide-react';
import { useToast } from '../ui/kit';
import { formatNumber } from '../i18n';
import type { OperationSummary } from '../layouts';
import { uploadMedia } from './media';
import { flushQueue, pendingFiles, useSosQueue } from './queue';

const SosDialog = lazy(() => import('../pages/sos').then((m) => ({ default: m.SosDialog })));

/** Other pages (My SOS) open the form through this event instead of importing the button. */
export const OPEN_SOS_EVENT = 'relief:sos-open';

export function SosFab({ operation: current }: { operation: OperationSummary | null }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const queue = useSosQueue();
  const waiting = queue.filter((q) => q.state !== 'failed').length;

  const flush = useCallback(() => {
    void flushQueue((clientRequestId, emergency) => {
      const files = pendingFiles.get(clientRequestId);
      pendingFiles.delete(clientRequestId);
      // Uploads run one by one in the background; failures stay visible on the SOS page.
      void (async () => {
        for (const f of files ?? []) await uploadMedia(emergency.id, f, undefined, () => undefined).catch(() => undefined);
      })();
    }, (reference, upload, clientRequestId) => {
      toast(t('sos.guest.sentLater', { ref: reference }));
      const files = pendingFiles.get(clientRequestId);
      pendingFiles.delete(clientRequestId);
      if (!upload) return;
      void (async () => {
        for (const f of files ?? []) await uploadMedia(upload.emergencyId, f, undefined, () => undefined, upload).catch(() => undefined);
      })();
    });
  }, [toast, t]);

  useEffect(() => {
    const onOpen = () => setOpen(true);
    window.addEventListener(OPEN_SOS_EVENT, onOpen);
    window.addEventListener('online', flush);
    const timer = setInterval(flush, 30_000);
    flush();
    return () => {
      window.removeEventListener(OPEN_SOS_EVENT, onOpen);
      window.removeEventListener('online', flush);
      clearInterval(timer);
    };
  }, [flush]);

  if (!current || current.relation !== 'observer') return null;
  return (
    <>
      <button type="button" className="sos-fab" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={t('sos.buttonLabel')}>
        <span className="sos-fab-ring" aria-hidden />
        <Siren size={26} aria-hidden />
        <span className="sos-fab-text" aria-hidden>
          {t('sos.button')}
        </span>
        {waiting > 0 && (
          <span className="badge-count sos-fab-badge">
            {formatNumber(waiting)}
            <span className="visually-hidden"> {t('sos.queue.waiting')}</span>
          </span>
        )}
      </button>
      {open && (
        <Suspense fallback={null}>
          <SosDialog onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
