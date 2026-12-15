import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

/**
 * Confirm before replacing the running extension.
 *
 * Reloading closes every extension page and stops an in-flight sidebar turn, so
 * the one irreversible click in the update flow asks first. The dialog is the
 * same modal primitive used elsewhere in settings rather than a native confirm.
 */
export function RestartUpdateDialog({
  open,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('options.about.update.restart')}</DialogTitle>
          <DialogDescription>{t('options.about.update.restartDescription')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button
            onClick={() => {
              onOpenChange(false);
              onConfirm();
            }}
          >
            {t('options.about.update.restart')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
