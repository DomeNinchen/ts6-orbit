import { useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import type { WidgetData, WidgetChannelNode as WidgetChannelNodeType, WidgetTheme } from '@ts6/common';
import { WIDGET_THEMES } from '@ts6/common';

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

/** A spacer; its banner lies behind the line or text as in the TeamSpeak client. */
export function SpacerChannel({ node, theme, apiBase }: { node: WidgetChannelNodeType; theme: WidgetTheme; apiBase: string }) {
  if (!node.banner) return <SpacerText node={node} theme={theme} />;
  return (
    <div style={{ ...bannerRowStyle(theme), display: 'grid', alignItems: 'center' }}>
      <BannerStrip src={bannerSrc(apiBase, node)} textStart={node.spacerType === 'left' || node.spacerType === 'repeat' ? 4 : undefined} />
      <SpacerText node={node} theme={theme} />
    </div>
  );
}

function SpacerText({ node, theme }: { node: WidgetChannelNodeType; theme: WidgetTheme }) {
  const t = WIDGET_THEMES[theme];

  if (node.spacerType === 'line' || node.spacerType === 'dashline' || node.spacerType === 'dotline') {
    const borderStyle = node.spacerType === 'dotline' ? 'dotted' : node.spacerType === 'dashline' ? 'dashed' : 'solid';
    return (
      <div style={{
        padding: '4px 4px',
        display: 'flex',
        alignItems: 'center',
      }}>
        <div style={{
          flex: 1,
          borderBottom: `1px ${borderStyle} ${t.border}`,
        }} />
      </div>
    );
  }

  const textAlign = node.spacerType === 'center' ? 'center' as const
    : node.spacerType === 'right' ? 'right' as const
    : 'left' as const;
  const text = node.spacerText || '';

  return (
    <div style={{
      padding: '2px 4px',
      fontSize: '11px',
      color: node.banner ? t.textPrimary : t.textSecondary,
      textAlign,
      fontWeight: 600,
      letterSpacing: '0.5px',
      // Spaces count in spacer names, as in the TeamSpeak client; the row clips what does not fit
      whiteSpace: 'pre',
      overflow: 'hidden',
      minHeight: '18px',
    }}>
      {node.spacerType === 'repeat' && text ? text.repeat(Math.ceil(400 / text.length)) : text}
    </div>
  );
}

/** Where the manager serves a channel's banner; a new key gives a changed banner a new address. */
export const bannerSrc = (apiBase: string, node: WidgetChannelNodeType) => `${apiBase}/banner/${node.cid}?v=${node.banner?.key}`;

/** Style of a row with a banner behind it: the strip goes under the row's text, which stays readable on any picture. */
export const bannerRowStyle = (theme: WidgetTheme): CSSProperties => ({
  position: 'relative', isolation: 'isolate', minHeight: 30, marginTop: 1, marginBottom: 1, boxSizing: 'border-box',
  textShadow: `0 0 2px ${WIDGET_THEMES[theme].background}, 0 0 4px ${WIDGET_THEMES[theme].background}, 0 0 6px ${WIDGET_THEMES[theme].background}`,
});

/**
 * The channel's banner behind its row, placed like in the TeamSpeak 6 client's tree (#604): at most
 * 500 px wide, from the left edge at every depth (so a picture split over several channels lines
 * up), cut to the row and fading out on the right. `textStart` is where the row's name begins; the
 * picture fades in from there. Left out = no text at the left.
 */
export function BannerStrip({ src, textStart }: { src: string; textStart?: number }) {
  const mask = `linear-gradient(to right, ${textStart === undefined ? '#000' : `rgba(0,0,0,0.1) ${textStart + 40}px, #000 ${textStart + 150}px`}, #000 calc(100% - 80px), transparent)`;
  return (
    <span aria-hidden style={{
      position: 'absolute', inset: 0, zIndex: -1, maxWidth: 500, overflow: 'hidden', borderRadius: 6,
      display: 'flex', alignItems: 'center', pointerEvents: 'none', maskImage: mask, WebkitMaskImage: mask,
    }}>
      {/* A banner the manager cannot hand out (too big, not a picture, no SSH query) just disappears. */}
      <img key={src} src={src} alt="" loading="lazy" style={{ maxWidth: 500, height: 'auto', flexShrink: 0 }} onError={(e) => { e.currentTarget.style.display = 'none'; }} />
    </span>
  );
}

/** The symbol before a channel's name: its icon on the TeamSpeak server (#671), or a # when it has none, until it has arrived, and when the manager cannot hand it out (no SSH query). */
export function ChannelIcon({ node, theme, apiBase }: { node: WidgetChannelNodeType; theme: WidgetTheme; apiBase: string }) {
  const { iconId } = node;
  const [arrived, setArrived] = useState<number>();
  return (
    <span aria-hidden style={{ display: 'grid', placeItems: 'center', width: 16, height: 16, flexShrink: 0, color: WIDGET_THEMES[theme].accent, fontWeight: 700, fontSize: 12 }}>
      {(!iconId || arrived !== iconId) && <span style={{ gridArea: '1 / 1' }}>#</span>}
      {iconId && (
        <img
          key={iconId} src={`${apiBase}/icon/${iconId}`} alt="" loading="lazy" onLoad={() => setArrived(iconId)}
          style={{ gridArea: '1 / 1', width: 16, height: 16, objectFit: 'contain', visibility: arrived === iconId ? 'visible' : 'hidden' }}
        />
      )}
    </span>
  );
}

function ChannelNode({ node, depth, showClients, theme, apiBase }: {
  node: WidgetChannelNodeType;
  depth: number;
  showClients: boolean;
  theme: WidgetTheme;
  apiBase: string;
}) {
  const { t: translate } = useTranslation();
  const t = WIDGET_THEMES[theme];
  const indent = depth * 16;

  return (
    <div>
      {/* Channel row; a spacer's clients and sub-channels follow it like any channel's (#600) */}
      {node.isspacer ? <SpacerChannel node={node} theme={theme} apiBase={apiBase} /> : <div style={{
        ...(node.banner && bannerRowStyle(theme)),
        paddingLeft: `${indent + 4}px`,
        paddingTop: '3px',
        paddingBottom: '3px',
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        fontSize: '12px',
      }}>
        {node.banner && <BannerStrip src={bannerSrc(apiBase, node)} textStart={indent + 4} />}
        <ChannelIcon node={node} theme={theme} apiBase={apiBase} />
        <span style={{ color: t.textPrimary, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {node.name}
        </span>
        {node.hasPassword && (
          <span style={{ color: t.textSecondary, fontSize: '10px', flexShrink: 0 }}>🔒</span>
        )}
        {node.clients.length > 0 && (
          <span style={{ color: t.textSecondary, fontSize: '10px', flexShrink: 0 }}>{node.clients.length}</span>
        )}
      </div>}

      {/* Clients */}
      {showClients && node.clients.map((client) => (
        <div key={client.clid} style={{
          paddingLeft: `${indent + 26}px`,
          paddingTop: '1px',
          paddingBottom: '1px',
          fontSize: '11px',
          color: t.clientColor,
          display: 'flex',
          alignItems: 'center',
          gap: '5px',
        }}>
          <span style={{
            width: '6px', height: '6px', borderRadius: '50%',
            background: t.clientColor, flexShrink: 0,
          }} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {client.nickname}
            {client.isAway && <span style={{ color: t.textSecondary }}> [{translate('components.widget.away')}]</span>}
            {client.isMuted && <span style={{ color: t.textSecondary }}> [{translate('components.widget.muted')}]</span>}
          </span>
        </div>
      ))}

      {/* Children */}
      {node.children.map((child) => (
        <ChannelNode key={child.cid} node={child} depth={depth + 1} showClients={showClients} theme={theme} apiBase={apiBase} />
      ))}
    </div>
  );
}

export function WidgetRenderer({ data, apiBase }: { data: WidgetData; apiBase: string }) {
  const { t: translate } = useTranslation();
  const t = WIDGET_THEMES[data.theme] || WIDGET_THEMES.dark;

  const joinUrl = data.serverHost
    ? `ts3server://${data.serverHost}${data.serverPort !== 9987 ? `?port=${data.serverPort}` : ''}`
    : null;

  return (
    <div style={{
      background: t.background,
      color: t.textPrimary,
      fontFamily: "'Segoe UI', 'Helvetica Neue', Arial, sans-serif",
      fontSize: '13px',
      minHeight: '100vh',
      padding: '14px',
      boxSizing: 'border-box',
    }}>
      {/* Header */}
      <div style={{
        borderBottom: `1px solid ${t.border}`,
        paddingBottom: '10px',
        marginBottom: '10px',
      }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          {joinUrl ? (
            <a
              href={joinUrl}
              style={{
                fontWeight: 700,
                color: t.accent,
                fontSize: '15px',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
                flex: 1,
                marginRight: '8px',
                textDecoration: 'none',
              }}
              title={translate('components.widget.clickToJoin')}
            >
              {data.serverName}
            </a>
          ) : (
            <span style={{
              fontWeight: 700,
              color: t.accent,
              fontSize: '15px',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              flex: 1,
              marginRight: '8px',
            }}>
              {data.serverName}
            </span>
          )}
          <span style={{
            background: t.clientColor,
            color: t.background,
            fontSize: '10px',
            padding: '2px 8px',
            borderRadius: '9999px',
            fontWeight: 600,
            flexShrink: 0,
            letterSpacing: '0.5px',
          }}>
            {translate('components.widget.online')}
          </span>
        </div>
        <div style={{
          marginTop: '6px',
          color: t.textSecondary,
          fontSize: '11px',
          display: 'flex',
          gap: '14px',
        }}>
          <span>{translate('components.widget.userCount', { count: data.onlineUsers, max: data.maxClients })}</span>
          <span>{translate('components.widget.uptime', { uptime: formatUptime(data.uptime) })}</span>
        </div>
      </div>

      {/* Channel Tree */}
      {data.showChannelTree && data.channelTree.length > 0 && (
        <div style={{ marginBottom: '10px' }}>
          {data.channelTree.map((node) => (
            <ChannelNode
              key={node.cid}
              node={node}
              depth={0}
              showClients={data.showClients}
              theme={data.theme}
              apiBase={apiBase}
            />
          ))}
        </div>
      )}

      {/* Footer */}
      <div style={{
        borderTop: `1px solid ${t.border}`,
        paddingTop: '8px',
        textAlign: 'center',
        color: t.textSecondary,
        fontSize: '9px',
      }}>
        {translate('components.widget.footer')}
      </div>
    </div>
  );
}
