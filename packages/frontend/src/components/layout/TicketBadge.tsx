import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { useOpenTickets } from '@/hooks/use-tickets';
import { cn } from '@/lib/utils';

/** The number of tickets that wait for the team, at the menu entry `to`; nothing at any other entry. */
export function NavBadge({ to, className }: { to: string; className?: string }) {
  return to === '/tickets' ? <TicketBadge className={className} /> : null;
}

function TicketBadge({ className }: { className?: string }) {
  const { t } = useTranslation();
  const count = useOpenTickets();
  if (count === 0) return null;
  return (
    // relative: in a menu that scrolls sideways the hidden text would otherwise widen the page.
    // Solid: the menu is dark in some light themes.
    <Badge className={cn('relative bg-amber-500 px-1.5 py-0 text-amber-950 tabular-nums', className)}>
      <span aria-hidden>{count > 99 ? '99+' : count}</span>
      <span className="sr-only">{t('nav.openTickets', { count })}</span>
    </Badge>
  );
}
