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
 * Ask before a panel-ownership change closes something the user can see.
 *
 * Two effects, one question shape (`panelChangeEffect` in
 * `lib/settings/panel-scope-mode.ts`):
 *
 * - **leaving tab-owned panels** reloads the extension, because Chrome cannot drop
 *   a tab's entry any other way — that closes every extension page and stops a
 *   reply that is still streaming;
 * - **entering them** disables the window-wide entry, which closes the panel that
 *   is open right now (the toolbar icon opens it again).
 *
 * Neither may happen on a keystroke: nothing is written while the question is
 * open, so cancelling leaves the stored pair and the control untouched.
 */
export function PanelOwnershipDialog({
  open,
  effect,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  effect: 'reload' | 'close-panel';
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const leaving = effect === 'reload';
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {t(leaving ? 'options.ui.panelNewTabReloadTitle' : 'options.ui.panelNewTabEnterTitle')}
          </DialogTitle>
          <DialogDescription>
            {t(
              leaving
                ? 'options.ui.panelNewTabReloadWarning'
                : 'options.ui.panelNewTabEnterWarning',
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant={leaving ? 'destructive' : 'default'}
            onClick={onConfirm}
          >
            {t(
              leaving
                ? 'options.ui.panelNewTabReloadConfirm'
                : 'options.ui.panelNewTabEnterConfirm',
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
