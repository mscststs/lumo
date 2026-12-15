import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { RestartUpdateDialog } from './RestartUpdateDialog';
import type { UseExtensionUpdateReturn } from './useExtensionUpdate';

/**
 * The About page's one page-level action: check, then restart once ready.
 *
 * While a check is in flight the button stays in place and disabled; when the
 * update is ready the same slot becomes the primary "restart to update" button,
 * so attention does not have to move between two controls.
 */
export function UpdateAction({ update }: { update: UseExtensionUpdateReturn }) {
  const { t } = useTranslation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const busy = update.status === 'checking' || update.status === 'preparing';
  const ready = update.status === 'ready';

  const label =
    update.status === 'checking'
      ? t('options.about.update.checking')
      : update.status === 'preparing'
        ? t('options.about.update.preparing')
        : ready
          ? t('options.about.update.restart')
          : t('options.about.update.check');

  return (
    <>
      <Button
        variant={ready ? 'default' : 'outline'}
        size="sm"
        disabled={busy}
        onClick={() => {
          if (ready) setConfirmOpen(true);
          else void update.check();
        }}
      >
        <RefreshCw className={`me-2 h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
        {label}
      </Button>
      <RestartUpdateDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        onConfirm={update.restart}
      />
    </>
  );
}
