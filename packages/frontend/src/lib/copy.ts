import { toast } from 'sonner';
import i18n from './i18n';

/** The browser only offers the clipboard on https and on localhost; elsewhere `navigator.clipboard` does not exist. */
export function copy(text: string) {
  const failed = () => toast.error(i18n.t('pages.console.result.copyFailed'));
  if (!navigator.clipboard) return failed();
  navigator.clipboard.writeText(text).then(() => toast.success(i18n.t('common.copied')), failed);
}
