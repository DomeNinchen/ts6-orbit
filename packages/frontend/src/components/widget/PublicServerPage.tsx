import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Clock, Lock, LogIn, MicOff, Moon, Users } from 'lucide-react';
import type { WidgetChannelNode, WidgetClient, WidgetData, WidgetServerGroup, WidgetThemePalette } from '@ts6/common';
import { WIDGET_THEMES } from '@ts6/common';
import { BannerStrip, SpacerChannel, bannerRowStyle, bannerSrc } from './WidgetRenderer';
import { MiniMarkdown } from './MiniMarkdown';
import { TAGLINE } from '@/lib/brand';

/**
 * The public server page (#555): a widget switched to the extended display. Fixed layout - a
 * navigation bar, the channel tree in the centre, the server box beside it. Strictly read-only,
 * no login, nothing loaded from other sites and nothing stored in the browser.
 *
 * The navigation lists the channel tree (always first, the start section) and About us / Rules / FAQ only when
 * the data carries them - the backend leaves out a section that is switched off or empty.
 */
type SectionId = 'channels' | 'about' | 'rules' | 'faq';
// The project's own branding (logo from the app itself, same origin).
const PROJECT_URL = 'https://github.com/DomeNinchen/ts6-orbit';

const SECTIONS: { id: SectionId; labelKey: string }[] = [
  { id: 'channels', labelKey: 'components.publicPage.nav.channels' },
  { id: 'about', labelKey: 'components.publicPage.nav.about' },
  { id: 'rules', labelKey: 'components.publicPage.nav.rules' },
  { id: 'faq', labelKey: 'components.publicPage.nav.faq' },
];

interface Ctx {
  data: WidgetData;
  palette: WidgetThemePalette;
  apiBase: string;
  groups: Map<number, WidgetServerGroup>;
  openClient: number | null;
  setOpenClient: (clid: number | null) => void;
  openChannel: number | null;
  setOpenChannel: (cid: number | null) => void;
}

/** TeamSpeak 6 accepts the TS3 link form; cid= joins that channel if the server allows it (tested with the real client). */
function joinLink(data: WidgetData, cid?: number): string {
  const params = new URLSearchParams({ port: String(data.serverPort) });
  if (cid !== undefined) params.set('cid', String(cid));
  return `ts3server://${data.serverHost}?${params}`;
}

function GroupIcon({ group, apiBase, size = 16 }: { group: WidgetServerGroup; apiBase: string; size?: number }) {
  return (
    <img
      src={`${apiBase}/icon/${group.iconId}`}
      alt={group.name}
      title={group.name}
      width={size}
      height={size}
      style={{ width: size, height: size, objectFit: 'contain', flexShrink: 0 }}
      // An icon the server cannot hand out (no SSH query) just disappears.
      onError={(e) => { e.currentTarget.style.display = 'none'; }}
    />
  );
}

function ClientRow({ client, depth, ctx }: { client: WidgetClient; depth: number; ctx: Ctx }) {
  const { t } = useTranslation();
  const p = ctx.palette;
  const open = ctx.openClient === client.clid;
  const groups = (client.groups ?? []).map((sgid) => ctx.groups.get(sgid)).filter((g): g is WidgetServerGroup => !!g);
  const status = client.isAway ? t('components.publicPage.status.away')
    : client.isIdle ? t('components.publicPage.status.idle')
    : client.isMuted ? t('components.publicPage.status.muted') : t('components.publicPage.status.online');
  // Away and idle are shown grey like in the dashboard's channel tree; idle also dimmed.
  const inactive = client.isAway || client.isIdle;

  return (
    <div style={{ paddingLeft: depth * 18 + 22 }}>
      <button
        type="button"
        aria-expanded={open}
        // A mouse opens the card on hover; touch and keyboard toggle it.
        onClick={(e) => { if ((e.nativeEvent as PointerEvent).pointerType !== 'mouse') ctx.setOpenClient(open ? null : client.clid); }}
        onPointerEnter={(e) => { if (e.pointerType === 'mouse') ctx.setOpenClient(client.clid); }}
        onPointerLeave={(e) => { if (e.pointerType === 'mouse') ctx.setOpenClient(null); }}
        style={{
          display: 'flex', alignItems: 'center', gap: 6, width: '100%', textAlign: 'left',
          background: open ? p.backgroundSecondary : 'transparent', border: 'none', borderRadius: 6,
          padding: '3px 6px', color: inactive ? p.textSecondary : p.clientColor, cursor: 'pointer', font: 'inherit', fontSize: 13,
        }}
      >
        <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: inactive ? p.textSecondary : p.clientColor, flexShrink: 0 }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{client.nickname}</span>
        {client.isMuted && <MicOff aria-label={t('components.publicPage.status.muted')} size={13} style={{ color: p.textSecondary, flexShrink: 0 }} />}
        {client.isAway && <Moon aria-label={t('components.publicPage.status.away')} size={13} style={{ color: p.textSecondary, flexShrink: 0 }} />}
        {client.isIdle && <Clock aria-label={t('components.publicPage.status.idle')} size={13} style={{ color: p.textSecondary, flexShrink: 0 }} />}
        <span style={{ marginLeft: 'auto', display: 'flex', gap: 3, flexShrink: 0 }}>
          {groups.map((g) => <GroupIcon key={g.sgid} group={g} apiBase={ctx.apiBase} />)}
        </span>
      </button>
      {open && (
        // The public client card: nickname, status and server groups - nothing else is ever sent.
        <div role="note" style={{
          margin: '2px 0 6px 6px', padding: '8px 10px', borderRadius: 8, border: `1px solid ${p.border}`,
          background: p.backgroundSecondary, color: p.textPrimary, fontSize: 12, maxWidth: 320,
        }}>
          <div style={{ fontWeight: 600, fontSize: 13, overflowWrap: 'anywhere' }}>{client.nickname}</div>
          <div style={{ color: p.textSecondary, marginTop: 2 }}>{status}</div>
          {groups.length > 0 && (
            <ul style={{ listStyle: 'none', margin: '6px 0 0', padding: 0, display: 'grid', gap: 3 }}>
              {groups.map((g) => (
                <li key={g.sgid} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <GroupIcon group={g} apiBase={ctx.apiBase} size={14} />
                  <span style={{ overflowWrap: 'anywhere' }}>{g.name}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** How TeamSpeak's banner mode fits the whole picture: 0 = as it is, 1 = stretched (at most 300 px high), 2 = full width, ratio kept. */
const BANNER_MODE_STYLE: CSSProperties[] = [{ maxWidth: '100%' }, { width: '100%', maxHeight: 300 }, { width: '100%' }];

/** The card of a channel (#604): its whole banner and the link that joins it. */
function ChannelCard({ node, depth, ctx }: { node: WidgetChannelNode; depth: number; ctx: Ctx }) {
  const { t } = useTranslation();
  const p = ctx.palette;
  return (
    <div role="note" style={{
      margin: '2px 0 6px', marginLeft: depth * 18 + 6, padding: 10, borderRadius: 8, border: `1px solid ${p.border}`,
      background: p.background, color: p.textPrimary, fontSize: 12, maxWidth: 522,
    }}>
      {node.banner && (
        <img
          key={node.banner.key} src={bannerSrc(ctx.apiBase, node)} alt=""
          style={{ ...(BANNER_MODE_STYLE[node.banner.mode] ?? BANNER_MODE_STYLE[0]), display: 'block', borderRadius: 6, marginBottom: 8 }}
          onError={(e) => { e.currentTarget.style.display = 'none'; }}
        />
      )}
      <div style={{ fontWeight: 600, fontSize: 13, overflowWrap: 'anywhere' }}>{node.name}</div>
      {node.hasPassword ? (
        // A password channel gets no join link: the visitor needs the password anyway, and it is never public.
        <div style={{ color: p.textSecondary, marginTop: 2 }}>{t('components.publicPage.passwordChannel')}</div>
      ) : (
        <a
          href={joinLink(ctx.data, node.cid)}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 6, marginTop: 8, borderRadius: 8, padding: '6px 12px', maxWidth: '100%',
            background: p.accent, color: p.background, fontWeight: 700, textDecoration: 'none', overflowWrap: 'anywhere',
          }}
        >
          <LogIn size={14} aria-hidden style={{ flexShrink: 0 }} /> {t('components.publicPage.joinChannel', { name: node.name })}
        </a>
      )}
    </div>
  );
}

function ChannelRow({ node, depth, ctx }: { node: WidgetChannelNode; depth: number; ctx: Ctx }) {
  const { t } = useTranslation();
  const p = ctx.palette;
  const open = ctx.openChannel === node.cid;
  const rowStyle: CSSProperties = {
    ...(node.banner && bannerRowStyle(ctx.data.theme)),
    display: 'flex', alignItems: 'center', gap: 6, width: '100%', textAlign: 'left', padding: '4px 6px', paddingLeft: depth * 18 + 6,
    borderRadius: 6, color: p.textPrimary, cursor: 'pointer', font: 'inherit', fontSize: 13,
  };
  const content = (
    <>
      {node.banner && <BannerStrip src={bannerSrc(ctx.apiBase, node)} textStart={depth * 18 + 6} />}
      <span aria-hidden style={{ color: p.accent, fontWeight: 700, fontSize: 12, flexShrink: 0 }}>#</span>
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>{node.name}</span>
      {node.hasPassword && <Lock aria-label={t('components.publicPage.passwordChannel')} size={13} style={{ color: p.textSecondary, flexShrink: 0 }} />}
      {node.clients.length > 0 && <span style={{ color: p.textSecondary, fontSize: 11, flexShrink: 0 }}>{node.clients.length}</span>}
    </>
  );

  return (
    <div>
      {/* A spacer is a channel too: its clients and sub-channels follow below it (#600). */}
      {node.isspacer ? <SpacerChannel node={node} theme={ctx.data.theme} apiBase={ctx.apiBase} /> : (
        <button type="button" aria-expanded={open} className="public-page-channel" style={rowStyle} onClick={() => ctx.setOpenChannel(open ? null : node.cid)}>
          {content}
        </button>
      )}
      {open && <ChannelCard node={node} depth={depth} ctx={ctx} />}
      {ctx.data.showClients && node.clients.map((c) => <ClientRow key={c.clid} client={c} depth={depth} ctx={ctx} />)}
      {node.children.map((child) => <ChannelRow key={child.cid} node={child} depth={depth + 1} ctx={ctx} />)}
    </div>
  );
}

export function PublicServerPage({ data, apiBase }: { data: WidgetData; apiBase: string }) {
  const { t } = useTranslation();
  const p = WIDGET_THEMES[data.theme] || WIDGET_THEMES.dark;
  const [chosen, setSection] = useState<SectionId>('channels');
  const sections = SECTIONS.filter((s) => s.id === 'channels' || !!data[s.id]?.length);
  // A section switched off while the page is open falls back to the channel tree on the next refresh.
  const section = sections.some((s) => s.id === chosen) ? chosen : 'channels';
  const text = section === 'about' || section === 'rules' ? data[section] : undefined;
  const [openClient, setOpenClient] = useState<number | null>(null);
  const [openChannel, setOpenChannel] = useState<number | null>(null);
  const ctx: Ctx = {
    data, palette: p, apiBase, openClient, setOpenClient, openChannel, setOpenChannel,
    groups: new Map((data.serverGroups ?? []).map((g) => [g.sgid, g])),
  };
  const address = data.serverPort === 9987 ? data.serverHost : `${data.serverHost}:${data.serverPort}`;
  const card: CSSProperties = { background: p.backgroundSecondary, border: `1px solid ${p.border}`, borderRadius: 12 };

  return (
    <div style={{ background: p.background, color: p.textPrimary, minHeight: '100vh', fontSize: 14 }}>
      <style>{`.public-page-channel:hover,.public-page-channel:focus-visible{background:${p.headerBg}}.public-page-channel:focus-visible{outline:2px solid ${p.accent};outline-offset:-2px}.public-page-faq-q:focus-visible{outline:2px solid ${p.accent};outline-offset:-2px;border-radius:8px}`}</style>
      <header style={{ background: p.headerBg, borderBottom: `1px solid ${p.border}` }}>
        <nav aria-label={t('components.publicPage.nav.label')} className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <span style={{ fontWeight: 700, fontSize: 16, color: p.accent }} className="min-w-0 truncate">{data.serverName}</span>
          <ul className="flex flex-wrap gap-1" style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {sections.map((s) => (
              <li key={s.id}>
                <button
                  type="button"
                  aria-current={section === s.id ? 'page' : undefined}
                  onClick={() => setSection(s.id)}
                  style={{
                    background: section === s.id ? p.backgroundSecondary : 'transparent', color: section === s.id ? p.textPrimary : p.textSecondary,
                    border: 'none', boxShadow: section === s.id ? `inset 0 -2px ${p.accent}` : 'none', borderRadius: 8, padding: '6px 12px', font: 'inherit', fontWeight: 600, cursor: 'pointer',
                  }}
                >
                  {t(s.labelKey)}
                </button>
              </li>
            ))}
          </ul>
          <a href={PROJECT_URL} target="_blank" rel="noopener noreferrer" aria-label={t('components.publicPage.projectLink')} title={`TS6 Orbit — ${TAGLINE}`} style={{ marginLeft: 'auto', display: 'flex', flexShrink: 0 }}>
            <img src="/logo-64.webp" alt="" width={26} height={26} style={{ width: 26, height: 26, objectFit: 'contain' }} />
          </a>
        </nav>
      </header>

      <main className="mx-auto grid max-w-6xl gap-4 px-4 py-5 md:grid-cols-[minmax(0,1fr)_300px]">
        {section === 'channels' && (
          <section aria-labelledby="public-page-tree" style={{ ...card, padding: 14 }} className="order-2 min-w-0 md:order-1">
            <h1 id="public-page-tree" style={{ fontSize: 15, fontWeight: 700, margin: '0 0 4px' }}>{t('components.publicPage.channelsTitle')}</h1>
            <p style={{ color: p.textSecondary, fontSize: 12, margin: '0 0 10px' }}>{t('components.publicPage.treeHint')}</p>
            {data.channelTree.length === 0
              ? <p style={{ color: p.textSecondary }}>{t('components.publicPage.noChannels')}</p>
              : data.channelTree.map((node) => <ChannelRow key={node.cid} node={node} depth={0} ctx={ctx} />)}
          </section>
        )}
        {text && (
          <section aria-labelledby="public-page-text" style={{ ...card, padding: 16 }} className="order-2 min-w-0 md:order-1">
            <h1 id="public-page-text" style={{ fontSize: 15, fontWeight: 700, margin: '0 0 12px' }}>{t(`components.publicPage.nav.${section}`)}</h1>
            <MiniMarkdown text={text} linkColor={p.accent} style={{ fontSize: 14 }} />
          </section>
        )}
        {section === 'faq' && data.faq && (
          <section aria-labelledby="public-page-faq" style={{ ...card, padding: 16 }} className="order-2 min-w-0 md:order-1">
            <h1 id="public-page-faq" style={{ fontSize: 15, fontWeight: 700, margin: '0 0 12px' }}>{t('components.publicPage.faqTitle')}</h1>
            <div style={{ display: 'grid', gap: 8 }}>
              {data.faq.map((entry, i) => (
                <details key={i} style={{ border: `1px solid ${p.border}`, borderRadius: 8, background: p.background }}>
                  <summary className="public-page-faq-q" style={{ cursor: 'pointer', padding: '10px 12px', fontWeight: 600, overflowWrap: 'anywhere' }}>{entry.question}</summary>
                  <MiniMarkdown text={entry.answer} linkColor={p.accent} style={{ padding: '0 12px 10px', fontSize: 14 }} />
                </details>
              ))}
            </div>
          </section>
        )}

        <aside style={{ ...card, padding: 16 }} className="order-1 h-fit md:order-2">
          <h2 style={{ fontSize: 15, fontWeight: 700, margin: 0, overflowWrap: 'anywhere' }}>{data.serverName}</h2>
          <dl style={{ margin: '10px 0 14px', display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '6px 12px', fontSize: 13 }}>
            <dt style={{ color: p.textSecondary }}>{t('components.publicPage.address')}</dt>
            <dd style={{ margin: 0, overflowWrap: 'anywhere', fontFamily: 'ui-monospace, monospace' }}>{address}</dd>
            <dt style={{ color: p.textSecondary }}>{t('components.publicPage.online')}</dt>
            <dd style={{ margin: 0, display: 'flex', alignItems: 'center', gap: 6 }}>
              <Users size={14} aria-hidden style={{ color: p.clientColor }} />
              {t('components.publicPage.onlineCount', { count: data.onlineUsers, max: data.maxClients })}
            </dd>
          </dl>
          <a
            href={joinLink(data)}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, borderRadius: 8, padding: '9px 12px',
              background: p.accent, color: p.background, fontWeight: 700, textDecoration: 'none',
            }}
          >
            <LogIn size={16} aria-hidden /> {t('components.publicPage.joinServer')}
          </a>
          <p style={{ color: p.textSecondary, fontSize: 12, margin: '10px 0 0' }}>{t('components.publicPage.alreadyConnected')}</p>
        </aside>

        {/* Under the main column on wide screens, last on narrow ones */}
        <footer className="order-3 md:col-start-1" style={{ display: 'flex', justifyContent: 'center', padding: '6px 0' }}>
          <a
            href={PROJECT_URL} target="_blank" rel="noopener noreferrer" aria-label={t('components.publicPage.projectLink')}
            style={{ display: 'flex', alignItems: 'center', gap: 10, color: p.textSecondary, textDecoration: 'none' }}
          >
            <img src="/logo-64.webp" alt="" width={32} height={32} style={{ width: 32, height: 32, objectFit: 'contain' }} />
            <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.25 }}>
              <span style={{ color: p.textPrimary, fontWeight: 700, fontSize: 14 }}>TS6 Orbit</span>
              <span style={{ fontSize: 12 }}>{TAGLINE}</span>
            </span>
          </a>
        </footer>
      </main>
    </div>
  );
}
