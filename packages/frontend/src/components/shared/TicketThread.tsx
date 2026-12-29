import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { TICKET_LIMITS } from '@ts6/common';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';

// Shared by the portal and the team's page (#706), so nothing of the admin interface comes in here.

export interface ThreadMessage {
  id: number;
  text: string;
  /** Written by whoever is looking: stands on the right. */
  own: boolean;
  /** Who and when. */
  head: ReactNode;
  foot?: ReactNode;
}

/** The messages of a ticket, oldest first. A new one is read out. */
export function TicketThread({ messages }: { messages: ThreadMessage[] }) {
  const { t } = useTranslation();
  return (
    <div role="log" aria-label={t('portal.tickets.messages')}>
      <ul className="space-y-3">
        {messages.map((m) => (
          <li key={m.id} className={cn('w-fit min-w-0 max-w-[90%] rounded-lg border border-border px-3 py-2 text-sm', m.own ? 'ml-auto bg-primary/10' : 'bg-muted/50')}>
            <div className="mb-1 text-xs text-muted-foreground">{m.head}</div>
            <p className="whitespace-pre-wrap break-words">{m.text}</p>
            {m.foot && <div className="mt-1 text-xs text-muted-foreground">{m.foot}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

export function TicketTextField({ label, value, onChange, disabled }: { label: string; value: string; onChange: (v: string) => void; disabled?: boolean }) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Textarea id={id} rows={5} value={value} disabled={disabled} maxLength={TICKET_LIMITS.textMax} aria-describedby={`${id}-count`} onChange={(e) => onChange(e.target.value)} />
      <p id={`${id}-count`} className="text-right text-xs tabular-nums text-muted-foreground">{value.length} / {TICKET_LIMITS.textMax}</p>
    </div>
  );
}
