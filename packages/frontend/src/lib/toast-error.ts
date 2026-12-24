import { toast } from 'sonner';
import i18n from './i18n';
import { errorReason } from './ts-errors';

/** `onError` of an action whose button already says what was tried: the toast needs only the reason. */
export const toastError = (err: unknown) => { toast.error(errorReason(err, i18n.t)); };
