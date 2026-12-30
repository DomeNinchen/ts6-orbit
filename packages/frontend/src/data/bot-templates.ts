import { Clock, Users, Shield, Globe, Zap, MessageSquare, Moon, Timer, Megaphone, Award, FolderPlus, Eye, Webhook, Sparkles, CircleDot, LogIn, BellRing, ShieldAlert, Pin, UserCheck, Server, MicOff, Layers, FolderX, UserMinus, Gauge, Music } from 'lucide-react';
import type { TFunction } from 'i18next';

export interface TemplateConfigField {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'textarea';
  placeholder?: string;
  defaultValue?: string;
  options?: { label: string; value: string }[];
  required?: boolean;
  /** Visual nesting depth (16px per level) - purely cosmetic, to show which fields belong together. */
  indent?: number;
  /** Field is only shown (and only enforced if required) when every one of these matches the current config. */
  conditions?: { field: string; value: string }[];
}

export interface BotTemplate {
  id: string;
  name: string;
  description: string;
  category: 'info-channels' | 'moderation' | 'automation' | 'integration';
  icon: React.ElementType;
  configFields: TemplateConfigField[];
  flowDataFactory: (config: Record<string, string>) => { nodes: any[]; edges: any[] };
  /** Adapts a config stored by an older version of the template before it is shown again (Reconfigure). */
  migrateConfig?: (stored: Record<string, string>) => Record<string, string>;
  /** Placeholders this template's message field(s) resolve automatically - shown to the user while customizing. */
  variablesHint?: string[];
}

let _id = 0;
let _eid = 0;
const nid = () => `tpl_${++_id}`;
// Own counter, independent of nid() - a node with two outgoing edges (e.g. an
// out/error pair) calls this twice in a row with no nid() call in between, so
// piggybacking on _id (as this used to) handed out the same id to both edges.
const eid = () => `tpl_e${++_eid}`;

function resetIds() { _id = 0; _eid = 0; }

/** Comma list from a config field, trimmed; quotes and backslashes dropped so a value can sit inside a condition's '...'. */
function idList(value: string | undefined): string[] {
  return String(value || '').split(',').map((s) => s.trim().replace(/['\\]/g, '')).filter(Boolean);
}
/** Condition text: the groups list (comma-separated server group IDs) has at least one of `ids`. */
function anyGroup(groupsExpr: string, ids: string[]): string {
  return ids.map((g) => `hasGroup(${groupsExpr},'${g}')`).join(' or ');
}

// Helper to build a simple linear flow
function makeNode(id: string, type: string, label: string, config: Record<string, any>, x: number, y: number) {
  return { id, type, label, config, x, y };
}
function makeEdge(id: string, source: string, target: string, sourcePort = 'out', targetPort = 'in') {
  return { id, source, sourcePort, target, targetPort };
}

/** Anti-VPN: the only condition before the provider choice (vpnapi.io's answer). */
const ANTI_VPN_LEGACY_CONDITION = 'temp.vpn.security.vpn == true or temp.vpn.security.proxy == true';

/**
 * Anti-VPN providers, checked against each one's docs and live answers (2026-12-19). `answered` is true
 * for any real answer (the field exists); a missing field throws in the expression and counts as false.
 * The key goes where the provider's docs put it: a query parameter or a header.
 */
const ANTI_VPN_PROVIDERS: Record<string, { url: string; keyParam?: string; keyHeader?: string; answered: string; condition: string }> = {
  vpnapi: {
    url: 'https://vpnapi.io/api/{{ip}}',
    keyParam: 'key',
    answered: 'temp.vpn.security.vpn == true or temp.vpn.security.vpn == false',
    condition: 'temp.vpn.security.vpn == true or temp.vpn.security.proxy == true or temp.vpn.security.tor == true',
  },
  vpndetection: {
    url: 'https://api.vpndetection.io/{{ip}}',
    keyHeader: 'X-Api-Key',
    answered: 'temp.vpn.is_vpn == true or temp.vpn.is_vpn == false',
    condition: 'temp.vpn.is_vpn == true or temp.vpn.is_tor == true',
  },
  proxycheck: {
    // short=1: the answer is flat instead of nested under the IP; tag=0: proxycheck.io does not store the lookup.
    url: 'https://proxycheck.io/v3/{{ip}}?short=1&tag=0',
    keyParam: 'key',
    answered: 'temp.vpn.detections.vpn == true or temp.vpn.detections.vpn == false',
    condition: 'temp.vpn.detections.vpn == true or temp.vpn.detections.proxy == true or temp.vpn.detections.tor == true',
  },
};

/** Music Schedule: switch times beyond this are dropped (one cron trigger + one play node each). */
const MUSIC_SCHEDULE_MAX = 12;

/** "HH:MM playlist <id>" / "HH:MM radio <id>", one per line; anything else is skipped. */
export function parseMusicSchedule(text: string | undefined): { hour: number; minute: number; kind: 'playlist' | 'radio'; id: number }[] {
  const entries: { hour: number; minute: number; kind: 'playlist' | 'radio'; id: number }[] = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^\s*(\d{1,2}):(\d{2})\s+(playlist|radio)\s+(\d+)\s*$/i.exec(line);
    if (!m || +m[1] > 23 || +m[2] > 59 || +m[4] < 1) continue;
    entries.push({ hour: +m[1], minute: +m[2], kind: m[3].toLowerCase() as 'playlist' | 'radio', id: +m[4] });
  }
  return entries.slice(0, MUSIC_SCHEDULE_MAX);
}

/** Scheduled Announcements: lines beyond this are dropped (one condition + one message node each). */
const SCHEDULED_ANNOUNCEMENTS_MAX = 10;

const DEFAULT_WELCOME_MESSAGE = 'Welcome {{event.client_nickname}}!\nOnline: {{temp.onlineCount}} | Team online: {{temp.teamOnline}}\nThis is your {{temp.dbInfo.0.client_totalconnections}}. visit.';

// Names, descriptions, config field labels and hint placeholders below are the only translated
// parts of a template - node labels and config values inside flowDataFactory
// become the actual bot flow the admin can freely rename/edit afterward, and
// message/channel-name defaults are TeamSpeak-facing bot output (same class
// as music-command-handler's replies), so both stay English like those do.
const TIMEZONE_OPTIONS = [
  { label: 'Europe/Berlin (CET/CEST)', value: 'Europe/Berlin' },
  { label: 'Europe/London (GMT/BST)', value: 'Europe/London' },
  { label: 'Europe/Paris (CET/CEST)', value: 'Europe/Paris' },
  { label: 'Europe/Moscow (MSK)', value: 'Europe/Moscow' },
  { label: 'America/New_York (EST/EDT)', value: 'America/New_York' },
  { label: 'America/Chicago (CST/CDT)', value: 'America/Chicago' },
  { label: 'America/Los_Angeles (PST/PDT)', value: 'America/Los_Angeles' },
  { label: 'Asia/Tokyo (JST)', value: 'Asia/Tokyo' },
  { label: 'UTC', value: 'UTC' },
];

export function getBotTemplates(t: TFunction): BotTemplate[] { return [
  // ===== INFO CHANNELS =====
  {
    id: 'clock-channel',
    name: t('data.botTemplates.items.clockChannel.name'),
    description: t('data.botTemplates.items.clockChannel.description'),
    category: 'info-channels',
    icon: Clock,
    configFields: [
      { key: 'channelId', label: t('data.botTemplates.items.clockChannel.fields.channelId.label'), type: 'number', placeholder: '42', required: true },
      { key: 'timezone', label: t('data.botTemplates.items.clockChannel.fields.timezone.label'), type: 'select', defaultValue: 'Europe/Berlin', options: TIMEZONE_OPTIONS },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Every Minute', { cron: '* * * * *', timezone: cfg.timezone || 'Europe/Berlin' }, 60, 80),
          makeNode(n2, 'action_channelEdit', 'Update Clock', { channelId: cfg.channelId, channel_name: '[cspacer]{{time.time}}' }, 300, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'online-counter',
    name: t('data.botTemplates.items.onlineCounter.name'),
    description: t('data.botTemplates.items.onlineCounter.description'),
    category: 'info-channels',
    icon: Users,
    configFields: [
      { key: 'channelId', label: t('data.botTemplates.items.onlineCounter.fields.channelId.label'), type: 'number', placeholder: '43', required: true },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid(), n3 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Every Minute', { cron: '* * * * *' }, 60, 80),
          makeNode(n2, 'action_webquery', 'Get Server Info', { command: 'serverinfo', storeAs: 'server' }, 300, 80),
          makeNode(n3, 'action_channelEdit', 'Update Counter', { channelId: cfg.channelId, channel_name: '[cspacer]Online: {{temp.server.0.virtualserver_clientsonline}}/{{temp.server.0.virtualserver_maxclients}}' }, 540, 80),
        ],
        edges: [makeEdge(eid(), n1, n2), makeEdge(eid(), n2, n3)],
      };
    },
  },
  {
    id: 'server-stats',
    name: t('data.botTemplates.items.serverStats.name'),
    description: t('data.botTemplates.items.serverStats.description'),
    category: 'info-channels',
    icon: Eye,
    configFields: [
      { key: 'uptimeChannelId', label: t('data.botTemplates.items.serverStats.fields.uptimeChannelId.label'), type: 'number', placeholder: '44', required: true },
      { key: 'clientsChannelId', label: t('data.botTemplates.items.serverStats.fields.clientsChannelId.label'), type: 'number', placeholder: '45', required: true },
      { key: 'channelCountChannelId', label: t('data.botTemplates.items.serverStats.fields.channelCountChannelId.label'), type: 'number', placeholder: '46', required: true },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid(), n3 = nid(), n4 = nid(), n5 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Every 5 Min', { cron: '*/5 * * * *' }, 60, 150),
          makeNode(n2, 'action_webquery', 'Get Server Info', { command: 'serverinfo', storeAs: 'server' }, 300, 150),
          makeNode(n3, 'action_channelEdit', 'Uptime', { channelId: cfg.uptimeChannelId, channel_name: '[cspacer]Uptime: {{temp.server.0.virtualserver_uptime|uptime}}' }, 540, 60),
          makeNode(n4, 'action_channelEdit', 'Clients', { channelId: cfg.clientsChannelId, channel_name: '[cspacer]Clients: {{temp.server.0.virtualserver_clientsonline}}/{{temp.server.0.virtualserver_maxclients}}' }, 540, 150),
          makeNode(n5, 'action_channelEdit', 'Channels', { channelId: cfg.channelCountChannelId, channel_name: '[cspacer]Channels: {{temp.server.0.virtualserver_channelsonline}}' }, 540, 240),
        ],
        edges: [
          makeEdge(eid(), n1, n2),
          makeEdge(eid(), n2, n3),
          makeEdge(eid(), n2, n4),
          makeEdge(eid(), n2, n5),
        ],
      };
    },
  },

  {
    id: 'animated-channel',
    name: t('data.botTemplates.items.animatedChannel.name'),
    description: t('data.botTemplates.items.animatedChannel.description'),
    category: 'info-channels',
    icon: Sparkles,
    configFields: [
      { key: 'channelId', label: t('data.botTemplates.items.animatedChannel.fields.channelId.label'), type: 'number', placeholder: '42', required: true },
      { key: 'text', label: t('data.botTemplates.items.animatedChannel.fields.text.label'), type: 'text', placeholder: 'Welcome to MyServer', required: true },
      { key: 'style', label: t('data.botTemplates.items.animatedChannel.fields.style.label'), type: 'select', defaultValue: 'scroll', options: [
        { label: t('data.botTemplates.items.animatedChannel.fields.style.options.0'), value: 'scroll' },
        { label: t('data.botTemplates.items.animatedChannel.fields.style.options.1'), value: 'typewriter' },
        { label: t('data.botTemplates.items.animatedChannel.fields.style.options.2'), value: 'bounce' },
        { label: t('data.botTemplates.items.animatedChannel.fields.style.options.3'), value: 'blink' },
        { label: t('data.botTemplates.items.animatedChannel.fields.style.options.4'), value: 'wave' },
        { label: t('data.botTemplates.items.animatedChannel.fields.style.options.5'), value: 'alternateCase' },
      ] },
      { key: 'intervalSeconds', label: t('data.botTemplates.items.animatedChannel.fields.intervalSeconds.label'), type: 'select', defaultValue: '3', options: [
        { label: t('data.botTemplates.items.animatedChannel.fields.intervalSeconds.options.0'), value: '5' },
        { label: t('data.botTemplates.items.animatedChannel.fields.intervalSeconds.options.1'), value: '3' },
        { label: t('data.botTemplates.items.animatedChannel.fields.intervalSeconds.options.2'), value: '2' },
        { label: t('data.botTemplates.items.animatedChannel.fields.intervalSeconds.options.3'), value: '1' },
        { label: t('data.botTemplates.items.animatedChannel.fields.intervalSeconds.options.4'), value: '0.5' },
        { label: t('data.botTemplates.items.animatedChannel.fields.intervalSeconds.options.5'), value: '0.25' },
      ] },
      { key: 'prefix', label: t('data.botTemplates.items.animatedChannel.fields.prefix.label'), type: 'text', placeholder: '[cspacer]', defaultValue: '[cspacer]' },
      { key: 'timezone', label: t('data.botTemplates.items.clockChannel.fields.timezone.label'), type: 'select', defaultValue: 'Europe/Berlin', options: TIMEZONE_OPTIONS },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid();
      return {
        nodes: [
          makeNode(n1, 'action_animatedChannel', 'Animated Channel', {
            channelId: cfg.channelId,
            text: cfg.text || 'Welcome to MyServer',
            style: cfg.style || 'scroll',
            intervalSeconds: cfg.intervalSeconds || '3',
            prefix: cfg.prefix || '[cspacer]',
            timezone: cfg.timezone || 'Europe/Berlin',
          }, 200, 100),
        ],
        edges: [],
      };
    },
  },
  {
    id: 'staff-online',
    name: t('data.botTemplates.items.staffOnline.name'),
    description: t('data.botTemplates.items.staffOnline.description'),
    category: 'info-channels',
    icon: UserCheck,
    configFields: [
      { key: 'groupIds', label: t('data.botTemplates.items.staffOnline.fields.groupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6,9' }), required: true },
      { key: 'channelId', label: t('data.botTemplates.items.staffOnline.fields.channelId.label'), type: 'number', placeholder: '42', required: true },
      { key: 'skipAway', label: t('data.botTemplates.items.staffOnline.fields.skipAway.label'), type: 'select', defaultValue: 'yes', options: [
        { label: t('data.botTemplates.items.staffOnline.fields.skipAway.options.0'), value: 'yes' },
        { label: t('data.botTemplates.items.staffOnline.fields.skipAway.options.1'), value: 'no' },
      ] },
      { key: 'excludeChannelIds', label: t('data.botTemplates.items.staffOnline.fields.excludeChannelIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '12' }) },
      { key: 'title', label: t('data.botTemplates.items.staffOnline.fields.title.label'), type: 'text', defaultValue: 'Staff online' },
      { key: 'emptyText', label: t('data.botTemplates.items.staffOnline.fields.emptyText.label'), type: 'text', defaultValue: 'No staff online right now.' },
      { key: 'countInName', label: t('data.botTemplates.items.staffOnline.fields.countInName.label'), type: 'select', defaultValue: 'no', options: [
        { label: t('data.botTemplates.items.staffOnline.fields.countInName.options.0'), value: 'no' },
        { label: t('data.botTemplates.items.staffOnline.fields.countInName.options.1'), value: 'yes' },
      ] },
      { key: 'nameTemplate', label: t('data.botTemplates.items.staffOnline.fields.nameTemplate.label'), type: 'text', defaultValue: '[cspacer]Staff online: {{temp.staffOnline}}', indent: 1, conditions: [{ field: 'countInName', value: 'yes' }] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const channelId = String(cfg.channelId || '').trim();
      const title = cfg.title || 'Staff online';
      const nodes: any[] = [];
      const edges: any[] = [];
      const nCron = nid(), nCount = nid(), nAny = nid(), nList = nid(), nNone = nid();
      nodes.push(makeNode(nCron, 'trigger_cron', 'Every Minute', { cron: '* * * * *' }, 60, 160));
      nodes.push(makeNode(nCount, 'action_countOnlineInGroups', 'Find Staff Online', {
        groupIds: cfg.groupIds || '', excludeChannelIds: cfg.excludeChannelIds || '', skipAway: cfg.skipAway !== 'no', storeAs: 'staffOnline', storeNamesAs: 'staffNames',
      }, 300, 160));
      edges.push(makeEdge(eid(), nCron, nCount));
      if (cfg.countInName === 'yes') {
        const n = nid();
        nodes.push(makeNode(n, 'action_channelEdit', 'Count in Name', { channelId, channel_name: cfg.nameTemplate || '[cspacer]Staff online: {{temp.staffOnline}}' }, 540, 400));
        edges.push(makeEdge(eid(), nCount, n));
      }
      nodes.push(makeNode(nAny, 'condition', 'Anyone Online?', { expression: 'temp.staffOnline > 0' }, 540, 160));
      nodes.push(makeNode(nList, 'action_channelEdit', 'List Names', { channelId, channel_description: `[b]${title} ({{temp.staffOnline}})[/b]\n{{temp.staffNames}}` }, 780, 40));
      nodes.push(makeNode(nNone, 'action_channelEdit', 'Nobody Online', { channelId, channel_description: `[b]${title}[/b]\n${cfg.emptyText || 'No staff online right now.'}` }, 780, 280));
      edges.push(makeEdge(eid(), nCount, nAny), makeEdge(eid(), nAny, nList, 'true', 'in'), makeEdge(eid(), nAny, nNone, 'false', 'in'));
      return { nodes, edges };
    },
  },
  {
    id: 'dynamic-server-name',
    name: t('data.botTemplates.items.dynamicServerName.name'),
    description: t('data.botTemplates.items.dynamicServerName.description'),
    category: 'info-channels',
    icon: Server,
    variablesHint: t('data.botTemplates.items.dynamicServerName.variablesHint', { returnObjects: true }) as string[],
    configFields: [
      { key: 'nameTemplate', label: t('data.botTemplates.items.dynamicServerName.fields.nameTemplate.label'), type: 'text', defaultValue: 'My Server | {{temp.onlineCount}} online', required: true },
      { key: 'schedule', label: t('data.botTemplates.items.dynamicServerName.fields.schedule.label'), type: 'select', defaultValue: '*/5 * * * *', options: [
        { label: t('data.botTemplates.items.dynamicServerName.fields.schedule.options.0'), value: '* * * * *' },
        { label: t('data.botTemplates.items.dynamicServerName.fields.schedule.options.1'), value: '*/5 * * * *' },
        { label: t('data.botTemplates.items.dynamicServerName.fields.schedule.options.2'), value: '*/15 * * * *' },
      ] },
      { key: 'timezone', label: t('data.botTemplates.items.clockChannel.fields.timezone.label'), type: 'select', defaultValue: 'Europe/Berlin', options: TIMEZONE_OPTIONS },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid(), n3 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Name Timer', { cron: cfg.schedule || '*/5 * * * *', timezone: cfg.timezone || 'Europe/Berlin' }, 60, 80),
          makeNode(n2, 'action_countOnlineInGroups', 'Count Online', { groupIds: '', storeAs: 'onlineCount' }, 300, 80),
          makeNode(n3, 'action_serverName', 'Set Server Name', { name: cfg.nameTemplate || 'My Server | {{temp.onlineCount}} online' }, 540, 80),
        ],
        edges: [makeEdge(eid(), n1, n2), makeEdge(eid(), n2, n3)],
      };
    },
  },

  // ===== AUTOMATION =====
  {
    id: 'welcome-message',
    name: t('data.botTemplates.items.welcomeMessage.name'),
    description: t('data.botTemplates.items.welcomeMessage.description'),
    category: 'automation',
    icon: MessageSquare,
    variablesHint: t('data.botTemplates.items.welcomeMessage.variablesHint', { returnObjects: true }) as string[],
    configFields: [
      { key: 'message', label: t('data.botTemplates.items.welcomeMessage.fields.message.label'), type: 'textarea', placeholder: DEFAULT_WELCOME_MESSAGE },
      { key: 'usePokeInstead', label: t('data.botTemplates.items.welcomeMessage.fields.usePokeInstead.label'), type: 'select', defaultValue: 'message', options: [{ label: t('data.botTemplates.items.welcomeMessage.fields.usePokeInstead.options.0'), value: 'message' }, { label: t('data.botTemplates.items.welcomeMessage.fields.usePokeInstead.options.1'), value: 'poke' }] },
      { key: 'ignoreGroupIds', label: t('data.botTemplates.items.welcomeMessage.fields.ignoreGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.items.welcomeMessage.fields.ignoreGroupIds.placeholder') },
      { key: 'countExcludeGroupIds', label: t('data.botTemplates.items.welcomeMessage.fields.countExcludeGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.items.welcomeMessage.fields.countExcludeGroupIds.placeholder') },
      { key: 'countExcludeMusicBots', label: t('data.botTemplates.items.welcomeMessage.fields.countExcludeMusicBots.label'), type: 'select', defaultValue: 'no', options: [{ label: t('data.botTemplates.items.welcomeMessage.fields.countExcludeMusicBots.options.0'), value: 'no' }, { label: t('data.botTemplates.items.welcomeMessage.fields.countExcludeMusicBots.options.1'), value: 'yes' }] },
      { key: 'teamGroupIds', label: t('data.botTemplates.items.welcomeMessage.fields.teamGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6,7' }) },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const usePoke = cfg.usePokeInstead === 'poke';
      const ignoreGroupIds = (cfg.ignoreGroupIds || '').split(',').map((s) => s.trim()).filter(Boolean);
      const teamGroupIds = (cfg.teamGroupIds || '').trim();
      const message = cfg.message || DEFAULT_WELCOME_MESSAGE;

      const nodes: any[] = [];
      const edges: any[] = [];
      let lastId: string;

      // --- Main chain: client joins. Deliberately linear (no node has more than one
      // incoming edge) - this engine walks edges depth-first with no "wait for all
      // branches" join, so a node reachable via two paths would run twice. ---
      const nTrigger = nid();
      nodes.push(makeNode(nTrigger, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 40, 200));
      const nHuman = nid();
      nodes.push(makeNode(nHuman, 'condition', 'Is Human?', { expression: 'event.client_type == 0' }, 280, 200));
      edges.push(makeEdge(eid(), nTrigger, nHuman));
      lastId = nHuman;

      if (ignoreGroupIds.length > 0) {
        const expr = ignoreGroupIds.map((g) => `hasGroup(event.client_servergroups,'${g}') == 0`).join(' and ');
        const nIgnoreGroups = nid();
        nodes.push(makeNode(nIgnoreGroups, 'condition', 'Not Ignored Group?', { expression: expr }, 520, 200));
        edges.push(makeEdge(eid(), lastId, nIgnoreGroups, 'true', 'in'));
        lastId = nIgnoreGroups;
      }

      const nNotOptedOut = nid();
      nodes.push(makeNode(nNotOptedOut, 'condition', 'Not Opted Out?', { expression: "contains(var.wmpIgnoredClients, event.client_unique_identifier) == 0" }, 760, 200));
      edges.push(makeEdge(eid(), lastId, nNotOptedOut, 'true', 'in'));
      lastId = nNotOptedOut;

      // Real users only - virtualserver_clientsonline (from serverinfo) counts
      // ServerQuery connections too (this bot's own identity, the admin WebUI's
      // own connection, SSH), inflating the number a joining user is shown.
      const nOnlineCount = nid();
      nodes.push(makeNode(nOnlineCount, 'action_countOnlineInGroups', 'Get Online Count', { groupIds: '', excludeGroupIds: cfg.countExcludeGroupIds || '', excludeOwnMusicBots: cfg.countExcludeMusicBots === 'yes', storeAs: 'onlineCount' }, 1000, 200));
      edges.push(makeEdge(eid(), lastId, nOnlineCount, 'true', 'in'));
      lastId = nOnlineCount;

      const nDbInfo = nid();
      nodes.push(makeNode(nDbInfo, 'action_webquery', 'Get Total Connections', { command: 'clientdbinfo', params: { cldbid: '{{event.client_database_id}}' }, storeAs: 'dbInfo' }, 1240, 200));
      edges.push(makeEdge(eid(), lastId, nDbInfo));
      lastId = nDbInfo;

      if (teamGroupIds) {
        const nTeamCount = nid();
        nodes.push(makeNode(nTeamCount, 'action_countOnlineInGroups', 'Count Team Online', { groupIds: teamGroupIds, storeAs: 'teamOnline' }, 1480, 200));
        edges.push(makeEdge(eid(), lastId, nTeamCount));
        lastId = nTeamCount;
      }

      const nSend = nid();
      nodes.push(
        usePoke
          ? makeNode(nSend, 'action_poke', 'Welcome Poke', { message }, 1720, 200)
          : makeNode(nSend, 'action_message', 'Welcome Msg', { targetMode: 'client', message }, 1720, 200)
      );
      edges.push(makeEdge(eid(), lastId, nSend));

      // --- Opt-out chain: !wmp ignore / !wmp unignore ---
      const y = 420;
      const nCmdTrigger = nid();
      nodes.push(makeNode(nCmdTrigger, 'trigger_command', '!wmp', { command: '!wmp' }, 40, y));
      const nSenderInfo = nid();
      nodes.push(makeNode(nSenderInfo, 'action_webquery', 'Get Sender UID', { command: 'clientinfo', params: { clid: '{{event.clid}}' }, storeAs: 'senderInfo' }, 280, y));
      edges.push(makeEdge(eid(), nCmdTrigger, nSenderInfo));

      const nIsIgnoreCmd = nid();
      nodes.push(makeNode(nIsIgnoreCmd, 'condition', 'Is "ignore"?', { expression: "event.command_args == 'ignore'" }, 520, y - 60));
      edges.push(makeEdge(eid(), nSenderInfo, nIsIgnoreCmd));
      const nAddIgnore = nid();
      nodes.push(makeNode(nAddIgnore, 'action_listMembership', 'Add to Ignore List', { listName: 'wmpIgnoredClients', operation: 'add', value: '{{temp.senderInfo.0.client_unique_identifier}}' }, 760, y - 60));
      edges.push(makeEdge(eid(), nIsIgnoreCmd, nAddIgnore, 'true', 'in'));
      const nConfirmIgnore = nid();
      nodes.push(makeNode(nConfirmIgnore, 'action_message', 'Confirm Ignore', { targetMode: 'client', message: "You won't receive welcome messages anymore. Use !wmp unignore to re-enable them." }, 1000, y - 60));
      edges.push(makeEdge(eid(), nAddIgnore, nConfirmIgnore));

      const nIsUnignoreCmd = nid();
      nodes.push(makeNode(nIsUnignoreCmd, 'condition', 'Is "unignore"?', { expression: "event.command_args == 'unignore'" }, 520, y + 60));
      edges.push(makeEdge(eid(), nSenderInfo, nIsUnignoreCmd));
      const nRemoveIgnore = nid();
      nodes.push(makeNode(nRemoveIgnore, 'action_listMembership', 'Remove from Ignore List', { listName: 'wmpIgnoredClients', operation: 'remove', value: '{{temp.senderInfo.0.client_unique_identifier}}' }, 760, y + 60));
      edges.push(makeEdge(eid(), nIsUnignoreCmd, nRemoveIgnore, 'true', 'in'));
      const nConfirmUnignore = nid();
      nodes.push(makeNode(nConfirmUnignore, 'action_message', 'Confirm Unignore', { targetMode: 'client', message: "You'll receive welcome messages again." }, 1000, y + 60));
      edges.push(makeEdge(eid(), nRemoveIgnore, nConfirmUnignore));

      return { nodes, edges };
    },
  },
  {
    // Rebuilt from the ground up, inspired by (and adapted for this app's own
    // engine from) the SinusBot script "Support Channel notifier + channel
    // creator" (v1.4) by Mortis and Andreas Fink
    // (https://github.com/mortisdotpro/support-channel-mover, MIT) - credit to
    // the original authors whose idea this template's behaviour is based on.
    id: 'support-system',
    name: t('data.botTemplates.items.supportSystem.name'),
    description: t('data.botTemplates.items.supportSystem.description'),
    category: 'automation',
    icon: Megaphone,
    variablesHint: t('data.botTemplates.items.supportSystem.variablesHint', { returnObjects: true }) as string[],
    configFields: [
      { key: 'supportChannelId', label: t('data.botTemplates.items.supportSystem.fields.supportChannelId.label'), type: 'number', placeholder: '15', required: true },
      { key: 'parentChannelId', label: t('data.botTemplates.items.supportSystem.fields.parentChannelId.label'), type: 'number', placeholder: t('data.botTemplates.examplePlaceholder', { value: '19' }) },
      { key: 'supporterGroupIds', label: t('data.botTemplates.items.supportSystem.fields.supporterGroupIds.label'), type: 'text', placeholder: '6,7', required: true },
      { key: 'afkChannelIds', label: t('data.botTemplates.items.supportSystem.fields.afkChannelIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '12,13' }) },
      { key: 'roomName', label: t('data.botTemplates.items.supportSystem.fields.roomName.label'), type: 'text', defaultValue: 'Support » {{temp.client.0.client_nickname}}' },
      { key: 'roomType', label: t('data.botTemplates.items.supportSystem.fields.roomType.label'), type: 'select', defaultValue: 'temporary', options: [
        { label: t('data.botTemplates.items.supportSystem.fields.roomType.options.0'), value: 'temporary' },
        { label: t('data.botTemplates.items.supportSystem.fields.roomType.options.1'), value: 'semipermanent' },
        { label: t('data.botTemplates.items.supportSystem.fields.roomType.options.2'), value: 'permanent' },
      ] },
      { key: 'notifyMethod', label: t('data.botTemplates.items.supportSystem.fields.notifyMethod.label'), type: 'select', defaultValue: 'poke', options: [
        { label: t('data.botTemplates.items.supportSystem.fields.notifyMethod.options.0'), value: 'poke' },
        { label: t('data.botTemplates.items.supportSystem.fields.notifyMethod.options.1'), value: 'chat' },
      ] },
      { key: 'userMessage', label: t('data.botTemplates.items.supportSystem.fields.userMessage.label'), type: 'text', defaultValue: 'A supporter has been notified.' },
      { key: 'supporterMessage', label: t('data.botTemplates.items.supportSystem.fields.supporterMessage.label'), type: 'text', defaultValue: 'A user needs help in the support channel.' },
      { key: 'offlineMessage', label: t('data.botTemplates.items.supportSystem.fields.offlineMessage.label'), type: 'text', defaultValue: 'No supporter is available right now, please try again later.' },
      { key: 'listMode', label: t('data.botTemplates.items.supportSystem.fields.listMode.label'), type: 'select', defaultValue: 'none', options: [
        { label: t('data.botTemplates.items.supportSystem.fields.listMode.options.0'), value: 'none' },
        { label: t('data.botTemplates.items.supportSystem.fields.listMode.options.1'), value: 'whitelist' },
        { label: t('data.botTemplates.items.supportSystem.fields.listMode.options.2'), value: 'blacklist' },
      ] },
      { key: 'listGroupIds', label: t('data.botTemplates.items.supportSystem.fields.listGroupIdsWhitelist.label'), type: 'text', placeholder: '8', required: true, indent: 1, conditions: [{ field: 'listMode', value: 'whitelist' }] },
      { key: 'listGroupIds', label: t('data.botTemplates.items.supportSystem.fields.listGroupIdsBlacklist.label'), type: 'text', placeholder: '9', required: true, indent: 1, conditions: [{ field: 'listMode', value: 'blacklist' }] },
      { key: 'blockedMessage', label: t('data.botTemplates.items.supportSystem.fields.blockedMessage.label'), type: 'text', defaultValue: 'You are not allowed to use the support channel.', indent: 1, conditions: [{ field: 'listMode', value: 'whitelist' }] },
      { key: 'blockedMessage', label: t('data.botTemplates.items.supportSystem.fields.blockedMessage.label'), type: 'text', defaultValue: 'You are not allowed to use the support channel.', indent: 1, conditions: [{ field: 'listMode', value: 'blacklist' }] },
      { key: 'waitingRoomToggle', label: t('data.botTemplates.items.supportSystem.fields.waitingRoomToggle.label'), type: 'select', defaultValue: 'no', options: [
        { label: t('data.botTemplates.items.supportSystem.fields.waitingRoomToggle.options.0'), value: 'no' },
        { label: t('data.botTemplates.items.supportSystem.fields.waitingRoomToggle.options.1'), value: 'yes' },
      ] },
      { key: 'waitingRoomOpenName', label: t('data.botTemplates.items.supportSystem.fields.waitingRoomOpenName.label'), type: 'text', defaultValue: 'Support — OPEN', indent: 1, conditions: [{ field: 'waitingRoomToggle', value: 'yes' }] },
      { key: 'waitingRoomClosedName', label: t('data.botTemplates.items.supportSystem.fields.waitingRoomClosedName.label'), type: 'text', defaultValue: 'Support — CLOSED', indent: 1, conditions: [{ field: 'waitingRoomToggle', value: 'yes' }] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const nodes: any[] = [];
      const edges: any[] = [];
      const notifyType = cfg.notifyMethod === 'chat' ? 'action_message' : 'action_poke';
      const supporterGroups = String(cfg.supporterGroupIds || '').split(',').map((s) => s.trim()).filter(Boolean);
      const listGroups = String(cfg.listGroupIds || '').split(',').map((s) => s.trim()).filter(Boolean);
      // Count real supporters online, parked-in-AFK ones excluded, shared by both branches.
      const countParams = { groupIds: cfg.supporterGroupIds || '', excludeChannelIds: cfg.afkChannelIds || '', storeAs: 'supporters' };

      // A message to the user (the client who just joined), via the chosen method.
      const notifyUser = (id: string, label: string, message: string, x: number, y: number) =>
        nodes.push(makeNode(id, notifyType, label, { message }, x, y));

      // Layout as a branched tree: the happy path runs along one horizontal spine (SPINE_Y),
      // every node in its own column (COL apart), and each dead-end offshoot (refused / no
      // supporter / creation failed) sits one column further and one clear row away - above
      // for the upper port (true), below for the lower one (false/error) - so no line has to
      // cross another or loop back around its own node. The waiting-room timer below uses
      // the same grid.
      const COL = 240;
      const SPINE_Y = 240;
      const offshootY = (port: string) => (port === 'true' ? SPINE_Y - 160 : SPINE_Y + 160);

      // ===== Branch 1: a client joins the support channel =====
      let x = 40;
      const nTrigger = nid();
      nodes.push(makeNode(nTrigger, 'trigger_event', 'Client Joins Support', { eventName: 'notifyclientmoved' }, x, SPINE_Y));
      x += COL;
      const nJoined = nid();
      nodes.push(makeNode(nJoined, 'condition', 'Joined Support?', { expression: `event.ctid == ${cfg.supportChannelId || 0}` }, x, SPINE_Y));
      edges.push(makeEdge(eid(), nTrigger, nJoined));
      x += COL;
      // notifyclientmoved carries clid/ctid but not nickname/groups/db-id - one clientinfo
      // lookup fills temp.client for the name placeholders, the list check and the move.
      const nInfo = nid();
      nodes.push(makeNode(nInfo, 'action_webquery', 'Get Client Info', { command: 'clientinfo', params: { clid: '{{event.clid}}' }, storeAs: 'client' }, x, SPINE_Y));
      edges.push(makeEdge(eid(), nJoined, nInfo, 'true', 'in'));
      x += COL;

      let last = nInfo;
      let lastPort: string | undefined = undefined;

      // White-/blacklist by server group (group IDs known now, folded into one expression).
      if ((cfg.listMode === 'whitelist' || cfg.listMode === 'blacklist') && listGroups.length) {
        const inList = listGroups.map((g) => `hasGroup(temp.client.0.client_servergroups, '${g}')`).join(' || ');
        const listX = x;
        const nList = nid();
        const label = cfg.listMode === 'whitelist' ? 'Allowed In?' : 'On Blacklist?';
        nodes.push(makeNode(nList, 'condition', label, { expression: inList }, listX, SPINE_Y));
        edges.push(makeEdge(eid(), last, nList, lastPort, 'in'));
        // The port that means "refused": false for a whitelist, true for a blacklist.
        const refusedPort = cfg.listMode === 'whitelist' ? 'false' : 'true';
        const allowedPort = cfg.listMode === 'whitelist' ? 'true' : 'false';
        if (cfg.blockedMessage) {
          const nBlocked = nid();
          notifyUser(nBlocked, 'Tell Blocked User', cfg.blockedMessage, listX + COL, offshootY(refusedPort));
          edges.push(makeEdge(eid(), nList, nBlocked, refusedPort, 'in'));
        }
        last = nList;
        lastPort = allowedPort;
        x += COL;
      }

      // Supporters online?
      const nCount = nid();
      nodes.push(makeNode(nCount, 'action_countOnlineInGroups', 'Count Supporters Online', countParams, x, SPINE_Y));
      edges.push(makeEdge(eid(), last, nCount, lastPort, 'in'));
      x += COL;
      const onlineX = x;
      const nOnline = nid();
      nodes.push(makeNode(nOnline, 'condition', 'Supporter Available?', { expression: 'temp.supporters > 0' }, onlineX, SPINE_Y));
      edges.push(makeEdge(eid(), nCount, nOnline));
      x += COL;

      // No supporter online -> tell the user, stop.
      if (cfg.offlineMessage) {
        const nOffline = nid();
        notifyUser(nOffline, 'No Supporter Online', cfg.offlineMessage, onlineX + COL, offshootY('false'));
        edges.push(makeEdge(eid(), nOnline, nOffline, 'false', 'in'));
      }

      // Supporter online -> notify user, notify supporters, create the room, move the user in.
      last = nOnline;
      lastPort = 'true';
      if (cfg.userMessage) {
        const nUser = nid();
        notifyUser(nUser, 'Reassure User', cfg.userMessage, x, SPINE_Y);
        edges.push(makeEdge(eid(), last, nUser, lastPort, 'in'));
        last = nUser;
        lastPort = undefined;
        x += COL;
      }
      if (cfg.supporterMessage) {
        for (const g of supporterGroups) {
          const nPoke = nid();
          nodes.push(makeNode(nPoke, 'action_pokeGroup', `Notify Supporters (${g})`, { groupId: g, message: cfg.supporterMessage }, x, SPINE_Y));
          edges.push(makeEdge(eid(), last, nPoke, lastPort, 'in'));
          last = nPoke;
          lastPort = undefined;
          x += COL;
        }
      }

      const channelParams: Record<string, string> = {
        channel_name: cfg.roomName || 'Support » {{temp.client.0.client_nickname}}',
        channel_codec: '4',
        channel_codec_quality: '6',
        channel_flag_maxclients_unlimited: '1',
        channel_codec_is_unencrypted: '1',
      };
      if (cfg.parentChannelId) channelParams.cpid = cfg.parentChannelId;
      if (cfg.roomType === 'permanent') channelParams.channel_flag_permanent = '1';
      else if (cfg.roomType === 'semipermanent') channelParams.channel_flag_semi_permanent = '1';
      else { channelParams.channel_flag_temporary = '1'; channelParams.channel_delete_delay = '0'; }

      const createX = x;
      const nCreate = nid();
      nodes.push(makeNode(nCreate, 'action_channelCreate', 'Create Support Room', { params: channelParams }, createX, SPINE_Y));
      edges.push(makeEdge(eid(), last, nCreate, lastPort, 'in'));
      x += COL;
      // If the room can't be created (e.g. a bad parent channel), tell the user instead of
      // failing silently.
      const nCreateErr = nid();
      notifyUser(nCreateErr, 'Creation Failed', 'Your support room could not be created, please contact an admin.', createX + COL, offshootY('error'));
      edges.push(makeEdge(eid(), nCreate, nCreateErr, 'error', 'in'));
      const nMove = nid();
      nodes.push(makeNode(nMove, 'action_move', 'Move User Into Room', { channelId: '{{temp.lastCreatedChannelId}}' }, x, SPINE_Y));
      edges.push(makeEdge(eid(), nCreate, nMove));

      // ===== Branch 2: keep the waiting room OPEN/CLOSED by supporter availability =====
      // Runs on a timer (not only when someone joins) - otherwise a closed room nobody can
      // enter would never re-open. A stored state avoids renaming the channel every minute.
      if (cfg.waitingRoomToggle === 'yes') {
        const wrVar = 'supportWaitingRoomState';
        const CRON_Y = 820; // its own spine, well below branch 1 and its lower offshoots
        const OPEN_Y = CRON_Y - 160; // true  -> open, one row up
        const CLOSED_Y = CRON_Y + 160; // false -> closed, one row down
        let cx = 40;
        const nCron = nid();
        nodes.push(makeNode(nCron, 'trigger_cron', 'Every Minute', { cron: '* * * * *' }, cx, CRON_Y));
        cx += COL;
        const nCronCount = nid();
        nodes.push(makeNode(nCronCount, 'action_countOnlineInGroups', 'Count Supporters Online', countParams, cx, CRON_Y));
        edges.push(makeEdge(eid(), nCron, nCronCount));
        cx += COL;
        const nCronOnline = nid();
        nodes.push(makeNode(nCronOnline, 'condition', 'Supporter Available?', { expression: 'temp.supporters > 0' }, cx, CRON_Y));
        edges.push(makeEdge(eid(), nCronCount, nCronOnline));
        const splitX = cx + COL; // both sub-branches start one column after the split

        // Open branch (supporters online -> room stays/becomes OPEN)
        let ox = splitX;
        const nReadOpen = nid();
        nodes.push(makeNode(nReadOpen, 'variable', 'Read State', { operation: 'get', name: wrVar, storeAs: 'wrState' }, ox, OPEN_Y));
        edges.push(makeEdge(eid(), nCronOnline, nReadOpen, 'true', 'in'));
        ox += COL;
        const nNeedOpen = nid();
        nodes.push(makeNode(nNeedOpen, 'condition', 'Not Open Yet?', { expression: 'temp.wrState != "open"' }, ox, OPEN_Y));
        edges.push(makeEdge(eid(), nReadOpen, nNeedOpen));
        ox += COL;
        const nOpen = nid();
        nodes.push(makeNode(nOpen, 'action_channelEdit', 'Open Waiting Room', { channelId: String(cfg.supportChannelId || 0), params: { channel_name: cfg.waitingRoomOpenName || 'Support — OPEN', channel_flag_maxclients_unlimited: '1' } }, ox, OPEN_Y));
        edges.push(makeEdge(eid(), nNeedOpen, nOpen, 'true', 'in'));
        ox += COL;
        const nMarkOpen = nid();
        nodes.push(makeNode(nMarkOpen, 'variable', 'Mark Open', { operation: 'set', name: wrVar, value: 'open' }, ox, OPEN_Y));
        edges.push(makeEdge(eid(), nOpen, nMarkOpen));

        // Closed branch (no supporter -> room becomes CLOSED)
        let clx = splitX;
        const nReadClosed = nid();
        nodes.push(makeNode(nReadClosed, 'variable', 'Read State', { operation: 'get', name: wrVar, storeAs: 'wrState' }, clx, CLOSED_Y));
        edges.push(makeEdge(eid(), nCronOnline, nReadClosed, 'false', 'in'));
        clx += COL;
        const nNeedClosed = nid();
        nodes.push(makeNode(nNeedClosed, 'condition', 'Not Closed Yet?', { expression: 'temp.wrState != "closed"' }, clx, CLOSED_Y));
        edges.push(makeEdge(eid(), nReadClosed, nNeedClosed));
        clx += COL;
        const nClosed = nid();
        nodes.push(makeNode(nClosed, 'action_channelEdit', 'Close Waiting Room', { channelId: String(cfg.supportChannelId || 0), params: { channel_name: cfg.waitingRoomClosedName || 'Support — CLOSED', channel_maxclients: '0', channel_flag_maxclients_unlimited: '0' } }, clx, CLOSED_Y));
        edges.push(makeEdge(eid(), nNeedClosed, nClosed, 'true', 'in'));
        clx += COL;
        const nMarkClosed = nid();
        nodes.push(makeNode(nMarkClosed, 'variable', 'Mark Closed', { operation: 'set', name: wrVar, value: 'closed' }, clx, CLOSED_Y));
        edges.push(makeEdge(eid(), nClosed, nMarkClosed));
      }

      return { nodes, edges };
    },
  },
  {
    // Rebuilt from the ground up, inspired by (and adapted for this app's own
    // engine from) the "Private Channel Manager" plugin for SinusBot by
    // Smorrebrod / Cedrik Paetz <cedrik.paetz@gmail.com> - credit to the
    // original design this template's shape and field set is based on.
    id: 'private-channel-creator',
    name: t('data.botTemplates.items.privateChannelCreator.name'),
    description: t('data.botTemplates.items.privateChannelCreator.description'),
    category: 'automation',
    icon: FolderPlus,
    variablesHint: t('data.botTemplates.items.privateChannelCreator.variablesHint', { returnObjects: true }) as string[],
    configFields: [
      { key: 'lobbyChannelId', label: t('data.botTemplates.items.privateChannelCreator.fields.lobbyChannelId.label'), type: 'number', placeholder: '20', required: true },
      { key: 'parentChannelId', label: t('data.botTemplates.items.privateChannelCreator.fields.parentChannelId.label'), type: 'number', placeholder: t('data.botTemplates.examplePlaceholder', { value: '19' }) },
      { key: 'channelPlacement', label: t('data.botTemplates.items.privateChannelCreator.fields.channelPlacement.label'), type: 'select', defaultValue: 'sibling', options: [{ label: t('data.botTemplates.items.privateChannelCreator.fields.channelPlacement.options.0'), value: 'sibling' }, { label: t('data.botTemplates.items.privateChannelCreator.fields.channelPlacement.options.1'), value: 'sub' }] },
      { key: 'channelAdminGroupId', label: t('data.botTemplates.items.privateChannelCreator.fields.channelAdminGroupId.label'), type: 'number', placeholder: '5', required: true },
      { key: 'channelNameTemplate', label: t('data.botTemplates.items.privateChannelCreator.fields.channelNameTemplate.label'), type: 'text', defaultValue: "{{temp.joinerInfo.0.client_nickname}}'s Private Channel" },
      { key: 'channelDescriptionTemplate', label: t('data.botTemplates.items.privateChannelCreator.fields.channelDescriptionTemplate.label'), type: 'textarea', placeholder: t('data.botTemplates.items.privateChannelCreator.fields.channelDescriptionTemplate.placeholder') },
      { key: 'privateChannelType', label: t('data.botTemplates.items.privateChannelCreator.fields.privateChannelType.label'), type: 'select', defaultValue: 'semipermanent', options: [{ label: t('data.botTemplates.items.privateChannelCreator.fields.privateChannelType.options.0'), value: 'permanent' }, { label: t('data.botTemplates.items.privateChannelCreator.fields.privateChannelType.options.1'), value: 'semipermanent' }, { label: t('data.botTemplates.items.privateChannelCreator.fields.privateChannelType.options.2'), value: 'temporary' }] },
      { key: 'autoGeneratePassword', label: t('data.botTemplates.items.privateChannelCreator.fields.autoGeneratePassword.label'), type: 'select', defaultValue: 'no', options: [{ label: t('data.botTemplates.items.privateChannelCreator.fields.autoGeneratePassword.options.0'), value: 'no' }, { label: t('data.botTemplates.items.privateChannelCreator.fields.autoGeneratePassword.options.1'), value: 'yes' }] },
      { key: 'spamProtectionEnabled', label: t('data.botTemplates.items.privateChannelCreator.fields.spamProtectionEnabled.label'), type: 'select', defaultValue: 'no', options: [{ label: t('data.botTemplates.items.privateChannelCreator.fields.spamProtectionEnabled.options.0'), value: 'no' }, { label: t('data.botTemplates.items.privateChannelCreator.fields.spamProtectionEnabled.options.1'), value: 'yes' }] },
      { key: 'spamProtectionMaxStrikes', label: t('data.botTemplates.items.privateChannelCreator.fields.spamProtectionMaxStrikes.label'), type: 'number', defaultValue: '10', indent: 1, conditions: [{ field: 'spamProtectionEnabled', value: 'yes' }] },
      { key: 'spamProtectionBanSeconds', label: t('data.botTemplates.items.privateChannelCreator.fields.spamProtectionBanSeconds.label'), type: 'number', defaultValue: '600', indent: 1, conditions: [{ field: 'spamProtectionEnabled', value: 'yes' }] },
      { key: 'channelCreateMessage', label: t('data.botTemplates.items.privateChannelCreator.fields.channelCreateMessage.label'), type: 'text', defaultValue: 'Your private channel has been created!' },
      { key: 'channelMoveMessage', label: t('data.botTemplates.items.privateChannelCreator.fields.channelMoveMessage.label'), type: 'text', defaultValue: 'You have been moved to your private channel.' },
      { key: 'channelErrorMessage', label: t('data.botTemplates.items.privateChannelCreator.fields.channelErrorMessage.label'), type: 'text', defaultValue: 'Your channel could not be created. Please try again, or contact an admin if this keeps happening.' },
      { key: 'channelPasswordMessage', label: t('data.botTemplates.items.privateChannelCreator.fields.channelPasswordMessage.label'), type: 'text', defaultValue: 'Your channel was created with a password. The password is:', conditions: [{ field: 'autoGeneratePassword', value: 'yes' }] },
      { key: 'spamProtectionBanMessage', label: t('data.botTemplates.items.privateChannelCreator.fields.spamProtectionBanMessage.label'), type: 'text', defaultValue: 'You have been banned for spamming the lobby.', conditions: [{ field: 'spamProtectionEnabled', value: 'yes' }] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const spamEnabled = cfg.spamProtectionEnabled === 'yes';
      const wantsPassword = cfg.autoGeneratePassword === 'yes';
      const isSubchannel = cfg.channelPlacement === 'sub';
      const effectiveLobbyId = cfg.parentChannelId || cfg.lobbyChannelId;
      // notifyclientmoved carries clid but not client_database_id/
      // client_unique_identifier/client_nickname - a clientinfo lookup right
      // after the trigger is the only way to get those (same gap this app
      // already worked around for chat-command triggers in Welcome Message).
      const strikeVar = `pcc_strikes_{{temp.joinerInfo.0.client_unique_identifier}}`;

      const nodes: any[] = [];
      const edges: any[] = [];
      let y = 80;
      const rowY = () => { const cur = y; y += 140; return cur; };

      const nTrigger = nid();
      nodes.push(makeNode(nTrigger, 'trigger_event', 'Client Moved', { eventName: 'notifyclientmoved' }, 40, 300));
      const nJoinedLobby = nid();
      nodes.push(makeNode(nJoinedLobby, 'condition', 'Joined Lobby?', { expression: `event.ctid == ${cfg.lobbyChannelId}` }, 280, 300));
      edges.push(makeEdge(eid(), nTrigger, nJoinedLobby));
      const nJoinerInfo = nid();
      nodes.push(makeNode(nJoinerInfo, 'action_webquery', 'Get Joiner Info', { command: 'clientinfo', params: { clid: '{{event.clid}}' }, storeAs: 'joinerInfo' }, 520, 300));
      edges.push(makeEdge(eid(), nJoinedLobby, nJoinerInfo, 'true', 'in'));
      let lastId = nJoinerInfo;
      let lastPort: string | undefined = undefined;
      let x = 760;

      if (spamEnabled) {
        const nIncrement = nid();
        nodes.push(makeNode(nIncrement, 'variable', 'Increment Strikes', { operation: 'increment', name: strikeVar, value: '1' }, x, 300));
        edges.push(makeEdge(eid(), lastId, nIncrement, lastPort, 'in'));
        x += 240;

        const nReadStrikes = nid();
        nodes.push(makeNode(nReadStrikes, 'variable', 'Read Strikes', { operation: 'get', name: strikeVar, storeAs: 'strikes' }, x, 300));
        edges.push(makeEdge(eid(), nIncrement, nReadStrikes));
        x += 240;

        const nExceeded = nid();
        nodes.push(makeNode(nExceeded, 'condition', 'Exceeded Max Strikes?', { expression: `temp.strikes > ${cfg.spamProtectionMaxStrikes || 10}` }, x, 300));
        edges.push(makeEdge(eid(), nReadStrikes, nExceeded));
        x += 240;

        const nBan = nid();
        nodes.push(makeNode(nBan, 'action_ban', 'Ban Spammer', { reason: cfg.spamProtectionBanMessage || 'You have been banned for spamming the lobby.', time: cfg.spamProtectionBanSeconds || 600 }, x, rowY()));
        edges.push(makeEdge(eid(), nExceeded, nBan, 'true', 'in'));

        lastId = nExceeded;
        lastPort = 'false';
      }

      const nCheckOwnership = nid();
      nodes.push(makeNode(nCheckOwnership, 'action_webquery', 'Check Ownership', { command: 'channelgroupclientlist', params: { cldbid: '{{temp.joinerInfo.0.client_database_id}}', cgid: cfg.channelAdminGroupId }, storeAs: 'ownership' }, x, 300));
      edges.push(makeEdge(eid(), lastId, nCheckOwnership, lastPort, 'in'));
      x += 240;

      const nAlreadyOwns = nid();
      nodes.push(makeNode(nAlreadyOwns, 'condition', 'Already Owns Channel?', { expression: 'count(temp.ownership) > 0' }, x, 300));
      edges.push(makeEdge(eid(), nCheckOwnership, nAlreadyOwns));
      x += 240;

      // --- Branch: already owns one - just move them back in ---
      const nMoveExisting = nid();
      nodes.push(makeNode(nMoveExisting, 'action_move', 'Move to Existing Channel', { channelId: '{{temp.ownership.0.cid}}' }, x, 220));
      edges.push(makeEdge(eid(), nAlreadyOwns, nMoveExisting, 'true', 'in'));
      const nMoveExistingMsg = nid();
      nodes.push(makeNode(nMoveExistingMsg, 'action_message', 'Send Move Message', { message: cfg.channelMoveMessage || 'You have been moved to your private channel.' }, x + 240, 220));
      edges.push(makeEdge(eid(), nMoveExisting, nMoveExistingMsg));

      // --- Branch: doesn't own one yet - create it ---
      let createX = x;
      let createLast = nAlreadyOwns;
      let createPort: string | undefined = 'false';

      // Declared now, wired at the end - every WebQuery step in this branch that
      // can realistically fail from a config mistake (a bad Parent Channel ID
      // override, a channel group the current identity can't actually assign)
      // reports it here instead of aborting the whole flow silently.
      const nCreateError = nid();
      const errorSources: { id: string; x: number }[] = [];

      let cpidExpr: string;
      if (isSubchannel) {
        cpidExpr = String(effectiveLobbyId);
      } else {
        const nLobbyInfo = nid();
        nodes.push(makeNode(nLobbyInfo, 'action_webquery', 'Get Lobby Parent', { command: 'channelinfo', params: { cid: effectiveLobbyId }, storeAs: 'lobbyInfo' }, createX, 400));
        edges.push(makeEdge(eid(), createLast, nLobbyInfo, createPort, 'in'));
        errorSources.push({ id: nLobbyInfo, x: createX });
        createLast = nLobbyInfo;
        createPort = undefined;
        createX += 240;
        cpidExpr = '{{temp.lobbyInfo.0.pid}}';
      }

      if (wantsPassword) {
        const nGenPassword = nid();
        nodes.push(makeNode(nGenPassword, 'action_generateCode', 'Generate Password', { length: 6, numericOnly: false, storeAs: 'channelPassword' }, createX, 400));
        edges.push(makeEdge(eid(), createLast, nGenPassword, createPort, 'in'));
        createLast = nGenPassword;
        createPort = undefined;
        createX += 240;
      }

      const channelParams: Record<string, any> = {
        channel_name: cfg.channelNameTemplate || "{{temp.joinerInfo.0.client_nickname}}'s Private Channel",
        cpid: cpidExpr,
        channel_codec: '4',
        channel_codec_quality: '6',
        channel_flag_maxclients_unlimited: '1',
        channel_codec_is_unencrypted: '1',
      };
      if (cfg.privateChannelType === 'permanent') channelParams.channel_flag_permanent = '1';
      else if (cfg.privateChannelType === 'temporary') channelParams.channel_flag_temporary = '1';
      else channelParams.channel_flag_semi_permanent = '1';
      if (cfg.channelDescriptionTemplate) channelParams.channel_description = cfg.channelDescriptionTemplate;
      if (wantsPassword) channelParams.channel_password = '{{temp.channelPassword}}';

      const nCreateChannel = nid();
      nodes.push(makeNode(nCreateChannel, 'action_channelCreate', 'Create Private Channel', { params: channelParams }, createX, 400));
      edges.push(makeEdge(eid(), createLast, nCreateChannel, createPort, 'in'));
      errorSources.push({ id: nCreateChannel, x: createX });
      createX += 240;

      const nSetOwner = nid();
      nodes.push(makeNode(nSetOwner, 'action_webquery', 'Set Owner', { command: 'setclientchannelgroup', params: { cgid: cfg.channelAdminGroupId, cid: '{{temp.lastCreatedChannelId}}', cldbid: '{{temp.joinerInfo.0.client_database_id}}' } }, createX, 400));
      edges.push(makeEdge(eid(), nCreateChannel, nSetOwner));
      errorSources.push({ id: nSetOwner, x: createX });
      const errorX = createX + 240;
      createX += 240;

      const nMoveNew = nid();
      nodes.push(makeNode(nMoveNew, 'action_move', 'Move to New Channel', { channelId: '{{temp.lastCreatedChannelId}}' }, createX, 400));
      edges.push(makeEdge(eid(), nSetOwner, nMoveNew));
      createX += 240;

      const nCreateMsg = nid();
      nodes.push(makeNode(nCreateMsg, 'action_message', 'Send Create Message', { message: cfg.channelCreateMessage || 'Your private channel has been created!' }, createX, 400));
      edges.push(makeEdge(eid(), nMoveNew, nCreateMsg));
      createX += 240;

      if (wantsPassword) {
        const nPasswordMsg = nid();
        nodes.push(makeNode(nPasswordMsg, 'action_message', 'Send Password Message', { message: `${cfg.channelPasswordMessage || 'Your channel was created with a password. The password is:'} {{temp.channelPassword}}` }, createX, 400));
        edges.push(makeEdge(eid(), nCreateMsg, nPasswordMsg));
      }

      // Error branch node, one row below the step right after Set Owner. Get Lobby Parent,
      // Create Private Channel and Set Owner all point here on failure. Set Owner, the
      // nearest, takes the automatic route; the others each get their own lane further
      // down and come up just before the input, so the orange lines only meet there. A
      // deeper lane comes up closer to the input, so no lane crosses another one's way up.
      const ERROR_Y = 560;
      nodes.push(makeNode(nCreateError, 'action_message', 'Send Error Message', { message: cfg.channelErrorMessage || 'Your channel could not be created. Please try again, or contact an admin if this keeps happening.' }, errorX, ERROR_Y));
      const laned = errorSources.length - 1;
      errorSources.reverse().forEach((src, lane) => {
        const edge: any = makeEdge(eid(), src.id, nCreateError, 'error', 'in');
        if (lane > 0) {
          const laneY = ERROR_Y + 40 + lane * 30;
          const stubX = src.x + 180 + 24; // where the error line leaves its node (editor's NODE_W + lead)
          edge.waypoints = [{ x: stubX, y: laneY }, { x: errorX - 30 - (laned - lane + 1) * 10, y: laneY }];
        }
        edges.push(edge);
      });

      return { nodes, edges };
    },
  },
  {
    id: 'channel-pool',
    name: t('data.botTemplates.items.channelPool.name'),
    description: t('data.botTemplates.items.channelPool.description'),
    category: 'automation',
    icon: FolderPlus,
    configFields: [
      { key: 'parentChannelId', label: t('data.botTemplates.items.channelPool.fields.parentChannelId.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '19' }), required: true },
      { key: 'nameTemplate', label: t('data.botTemplates.items.channelPool.fields.nameTemplate.label'), type: 'text', defaultValue: 'Talk {n}', required: true },
      { key: 'minFree', label: t('data.botTemplates.items.channelPool.fields.minFree.label'), type: 'number', defaultValue: '1', required: true },
      { key: 'maxChannels', label: t('data.botTemplates.items.channelPool.fields.maxChannels.label'), type: 'number', defaultValue: '10', required: true },
      { key: 'channelKind', label: t('data.botTemplates.items.channelPool.fields.channelKind.label'), type: 'select', defaultValue: 'semi', options: [
        { label: t('data.botTemplates.items.channelPool.fields.channelKind.options.0'), value: 'semi' },
        { label: t('data.botTemplates.items.channelPool.fields.channelKind.options.1'), value: 'permanent' },
      ] },
      { key: 'maxClients', label: t('data.botTemplates.items.channelPool.fields.maxClients.label'), type: 'number', placeholder: '0' },
      { key: 'removeExtra', label: t('data.botTemplates.items.channelPool.fields.removeExtra.label'), type: 'select', defaultValue: 'yes', options: [
        { label: t('data.botTemplates.items.channelPool.fields.removeExtra.options.0'), value: 'yes' },
        { label: t('data.botTemplates.items.channelPool.fields.removeExtra.options.1'), value: 'no' },
      ] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const nPool = nid();
      // Joins, moves and leaves change which channels are free; the minute timer catches anything missed.
      const triggers: [string, Record<string, string>][] = [
        ['Client Enter', { eventName: 'notifycliententerview' }],
        ['Client Moved', { eventName: 'notifyclientmoved' }],
        ['Client Left', { eventName: 'notifyclientleftview' }],
      ];
      const nodes: any[] = [makeNode(nPool, 'action_channelPool', 'Keep Free Channels', {
        parentChannelId: idList(cfg.parentChannelId)[0] ?? '', nameTemplate: cfg.nameTemplate || 'Talk {n}',
        minFree: cfg.minFree || '1', maxChannels: cfg.maxChannels || '10', channelKind: cfg.channelKind === 'permanent' ? 'permanent' : 'semi',
        maxClients: cfg.maxClients || '0', removeExtra: cfg.removeExtra !== 'no',
      }, 300, 80)];
      const edges: any[] = [];
      const add = (label: string, type: string, config: Record<string, string>, y: number) => {
        const id = nid();
        nodes.push(makeNode(id, type, label, config, 60, y));
        edges.push(makeEdge(eid(), id, nPool));
      };
      add('Every Minute', 'trigger_cron', { cron: '* * * * *' }, 80);
      triggers.forEach(([label, config], i) => add(label, 'trigger_event', config, 200 + i * 120));
      return { nodes, edges };
    },
  },
  {
    id: 'auto-rank',
    name: t('data.botTemplates.items.autoRank.name'),
    description: t('data.botTemplates.items.autoRank.description'),
    category: 'automation',
    icon: Award,
    configFields: [
      { key: 'ranks', label: t('data.botTemplates.items.autoRank.fields.ranks.label'), type: 'text', placeholder: '[{"hours":10,"groupId":"7"},{"hours":50,"groupId":"8"}]', required: true },
      { key: 'mode', label: t('data.botTemplates.items.autoRank.fields.mode.label'), type: 'select', defaultValue: 'accumulatedTime', options: [{ label: t('data.botTemplates.items.autoRank.fields.mode.options.0'), value: 'accumulatedTime' }, { label: t('data.botTemplates.items.autoRank.fields.mode.options.1'), value: 'firstConnectionAge' }] },
      { key: 'excludeGroupIds', label: t('data.botTemplates.items.autoRank.fields.excludeGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.items.autoRank.fields.excludeGroupIds.placeholder') },
      { key: 'pollInterval', label: t('data.botTemplates.items.autoRank.fields.pollInterval.label'), type: 'select', defaultValue: '*/5 * * * *', options: [{ label: t('data.botTemplates.items.autoRank.fields.pollInterval.options.0'), value: '*/5 * * * *' }, { label: t('data.botTemplates.items.autoRank.fields.pollInterval.options.1'), value: '*/15 * * * *' }, { label: t('data.botTemplates.items.autoRank.fields.pollInterval.options.2'), value: '0 * * * *' }] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Rank Timer', { cron: cfg.pollInterval || '*/5 * * * *' }, 60, 80),
          makeNode(n2, 'action_rankCheck', 'Check Ranks', { ranks: cfg.ranks || '[]', mode: cfg.mode || 'accumulatedTime', excludeGroupIds: cfg.excludeGroupIds || '' }, 300, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'last-seen-tracker',
    name: t('data.botTemplates.items.lastSeenTracker.name'),
    description: t('data.botTemplates.items.lastSeenTracker.description'),
    category: 'automation',
    icon: Clock,
    configFields: [],
    flowDataFactory: () => {
      resetIds();
      // TeamSpeak's leave event carries only the connection's clid, not who it was: the join
      // event (which has the database ID) remembers it per clid, the leave event looks it up.
      const n1 = nid(), n2 = nid(), n3 = nid(), n4 = nid(), n5 = nid(), n6 = nid(), n7 = nid(), n8 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 60, 80),
          makeNode(n2, 'condition', 'Is Human?', { expression: 'event.client_type == 0' }, 300, 80),
          makeNode(n3, 'variable', 'Remember Client', { operation: 'set', name: 'clid_{{event.clid}}', value: '{{event.client_database_id}}' }, 540, 80),
          makeNode(n4, 'trigger_event', 'Client Leave', { eventName: 'notifyclientleftview' }, 60, 260),
          makeNode(n5, 'variable', 'Look Up Client', { operation: 'get', name: 'clid_{{event.clid}}', storeAs: 'dbid' }, 300, 260),
          makeNode(n6, 'condition', 'Known Client?', { expression: 'temp.dbid != ""' }, 540, 260),
          makeNode(n7, 'variable', 'Store Timestamp', { operation: 'set', name: 'lastseen_{{temp.dbid}}', value: '{{time.timestamp}}' }, 780, 260),
          makeNode(n8, 'log', 'Log Leave', { level: 'info', message: 'dbid={{temp.dbid}} left ({{event.reasonmsg}})' }, 1020, 260),
        ],
        edges: [
          makeEdge(eid(), n1, n2),
          makeEdge(eid(), n2, n3, 'true', 'in'),
          makeEdge(eid(), n4, n5),
          makeEdge(eid(), n5, n6),
          makeEdge(eid(), n6, n7, 'true', 'in'),
          makeEdge(eid(), n7, n8),
        ],
      };
    },
  },
  {
    id: 'auto-move-on-connect',
    name: t('data.botTemplates.items.autoMoveOnConnect.name'),
    description: t('data.botTemplates.items.autoMoveOnConnect.description'),
    category: 'automation',
    icon: LogIn,
    configFields: [
      { key: 'groupIds1', label: t('data.botTemplates.items.autoMoveOnConnect.fields.groupIds.label', { n: 1 }), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '9,10' }), required: true },
      { key: 'channelId1', label: t('data.botTemplates.items.autoMoveOnConnect.fields.channelId.label', { n: 1 }), type: 'number', placeholder: '20', required: true, indent: 1 },
      { key: 'groupIds2', label: t('data.botTemplates.items.autoMoveOnConnect.fields.groupIds.label', { n: 2 }), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '11' }) },
      { key: 'channelId2', label: t('data.botTemplates.items.autoMoveOnConnect.fields.channelId.label', { n: 2 }), type: 'number', placeholder: '21', indent: 1 },
      { key: 'groupIds3', label: t('data.botTemplates.items.autoMoveOnConnect.fields.groupIds.label', { n: 3 }), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '12' }) },
      { key: 'channelId3', label: t('data.botTemplates.items.autoMoveOnConnect.fields.channelId.label', { n: 3 }), type: 'number', placeholder: '22', indent: 1 },
      { key: 'onlyFromChannelId', label: t('data.botTemplates.items.autoMoveOnConnect.fields.onlyFromChannelId.label'), type: 'number', placeholder: t('data.botTemplates.items.autoMoveOnConnect.fields.onlyFromChannelId.placeholder') },
      { key: 'message', label: t('data.botTemplates.items.autoMoveOnConnect.fields.message.label'), type: 'text', placeholder: 'You have been moved to your channel.' },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      // A rule counts only with both halves; the first matching rule wins (false port -> next rule).
      const rules = [1, 2, 3]
        .map((i) => ({ groups: idList(cfg[`groupIds${i}`]), channelId: String(cfg[`channelId${i}`] || '').trim() }))
        .filter((r) => r.groups.length > 0 && r.channelId);
      const nodes: any[] = [];
      const edges: any[] = [];
      const Y = 200;
      const nTrigger = nid();
      nodes.push(makeNode(nTrigger, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 40, Y));
      const nHuman = nid();
      nodes.push(makeNode(nHuman, 'condition', 'Is Human?', { expression: 'event.client_type == 0' }, 280, Y));
      edges.push(makeEdge(eid(), nTrigger, nHuman));
      let last = nHuman;
      let x = 520;
      const onlyFrom = String(cfg.onlyFromChannelId || '').trim();
      if (onlyFrom) {
        const n = nid();
        nodes.push(makeNode(n, 'condition', 'Arrived in Channel?', { expression: `event.ctid == ${onlyFrom}` }, x, Y));
        edges.push(makeEdge(eid(), last, n, 'true', 'in'));
        last = n;
        x += 240;
      }
      // Staircase: rule i's condition sits one column right of and one row below rule i-1's;
      // its true branch (the move) goes one row up, its false branch on to the next rule.
      let port = 'true';
      rules.forEach((r, i) => {
        const cx = x + i * 240, cy = Y + i * 120;
        const nCond = nid();
        nodes.push(makeNode(nCond, 'condition', `Rule ${i + 1}: In Group?`, { expression: anyGroup('event.client_servergroups', r.groups) }, cx, cy));
        edges.push(makeEdge(eid(), last, nCond, port, 'in'));
        const nMove = nid();
        nodes.push(makeNode(nMove, 'action_move', `Move to Channel ${r.channelId}`, { channelId: r.channelId }, cx + 240, cy - 120));
        edges.push(makeEdge(eid(), nCond, nMove, 'true', 'in'));
        if (cfg.message) {
          const nMsg = nid();
          nodes.push(makeNode(nMsg, 'action_message', 'Tell Client', { targetMode: 'client', message: cfg.message }, cx + 480, cy - 120));
          edges.push(makeEdge(eid(), nMove, nMsg));
        }
        last = nCond;
        port = 'false';
      });
      return { nodes, edges };
    },
  },
  {
    id: 'group-notify',
    name: t('data.botTemplates.items.groupNotify.name'),
    description: t('data.botTemplates.items.groupNotify.description'),
    category: 'automation',
    icon: BellRing,
    variablesHint: t('data.botTemplates.items.groupNotify.variablesHint', { returnObjects: true }) as string[],
    configFields: [
      { key: 'watchGroupIds', label: t('data.botTemplates.items.groupNotify.fields.watchGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '9,10' }), required: true },
      { key: 'notifyGroupIds', label: t('data.botTemplates.items.groupNotify.fields.notifyGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6' }), required: true },
      { key: 'message', label: t('data.botTemplates.items.groupNotify.fields.message.label'), type: 'text', defaultValue: '{{event.client_nickname}} is now online.' },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const watch = idList(cfg.watchGroupIds);
      const notify = idList(cfg.notifyGroupIds);
      const message = cfg.message || '{{event.client_nickname}} is now online.';
      const nodes: any[] = [];
      const edges: any[] = [];
      const nTrigger = nid(), nHuman = nid(), nWatched = nid(), nLog = nid();
      nodes.push(makeNode(nTrigger, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 60, 80));
      nodes.push(makeNode(nHuman, 'condition', 'Is Human?', { expression: 'event.client_type == 0' }, 300, 80));
      nodes.push(makeNode(nWatched, 'condition', 'In Watched Group?', { expression: watch.length ? anyGroup('event.client_servergroups', watch) : '0' }, 540, 80));
      nodes.push(makeNode(nLog, 'log', 'Log Connect', { level: 'info', message: `Group notify: ${message}` }, 780, 80));
      edges.push(makeEdge(eid(), nTrigger, nHuman), makeEdge(eid(), nHuman, nWatched, 'true', 'in'), makeEdge(eid(), nWatched, nLog, 'true', 'in'));
      // Pokes last and in their own row: a poke that fails (TeamSpeak refuses the default group) ends the run.
      let prev = nWatched;
      let port: string | undefined = 'true';
      notify.forEach((g, i) => {
        const n = nid();
        nodes.push(makeNode(n, 'action_pokeGroup', `Poke Group ${g}`, { groupId: g, message }, 780 + i * 240, 220));
        edges.push(makeEdge(eid(), prev, n, port, 'in'));
        prev = n;
        port = undefined;
      });
      return { nodes, edges };
    },
  },
  {
    id: 'scheduled-announcements',
    name: t('data.botTemplates.items.scheduledAnnouncements.name'),
    description: t('data.botTemplates.items.scheduledAnnouncements.description'),
    category: 'automation',
    icon: Megaphone,
    configFields: [
      { key: 'messages', label: t('data.botTemplates.items.scheduledAnnouncements.fields.messages.label'), type: 'textarea', placeholder: 'Visit our website: example.com\nPlease read the rules in the info channel.', required: true },
      { key: 'schedule', label: t('data.botTemplates.items.scheduledAnnouncements.fields.schedule.label'), type: 'select', defaultValue: '0 * * * *', options: [
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.schedule.options.0'), value: '*/15 * * * *' },
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.schedule.options.1'), value: '*/30 * * * *' },
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.schedule.options.2'), value: '0 * * * *' },
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.schedule.options.3'), value: '0 */2 * * *' },
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.schedule.options.4'), value: '0 */6 * * *' },
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.schedule.options.5'), value: '0 20 * * *' },
      ] },
      { key: 'timezone', label: t('data.botTemplates.items.clockChannel.fields.timezone.label'), type: 'select', defaultValue: 'Europe/Berlin', options: TIMEZONE_OPTIONS },
      { key: 'mode', label: t('data.botTemplates.items.scheduledAnnouncements.fields.mode.label'), type: 'select', defaultValue: 'rotate', options: [
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.mode.options.0'), value: 'rotate' },
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.mode.options.1'), value: 'all' },
      ] },
      { key: 'target', label: t('data.botTemplates.items.scheduledAnnouncements.fields.target.label'), type: 'select', defaultValue: 'server', options: [
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.target.options.0'), value: 'server' },
        { label: t('data.botTemplates.items.scheduledAnnouncements.fields.target.options.1'), value: 'channel' },
      ] },
      { key: 'channelId', label: t('data.botTemplates.items.scheduledAnnouncements.fields.channelId.label'), type: 'number', placeholder: '42', required: true, indent: 1, conditions: [{ field: 'target', value: 'channel' }] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const lines = String(cfg.messages || '').split('\n').map((l) => l.trim()).filter(Boolean).slice(0, SCHEDULED_ANNOUNCEMENTS_MAX);
      if (lines.length === 0) lines.push('Welcome to our server!');
      const toChannel = cfg.target === 'channel';
      const msgConfig = (message: string) => toChannel
        ? { targetMode: 'channel', target: String(cfg.channelId || ''), message }
        : { targetMode: 'server', message };
      const nodes: any[] = [];
      const edges: any[] = [];
      const nTrigger = nid();
      nodes.push(makeNode(nTrigger, 'trigger_cron', 'Announcement Timer', { cron: cfg.schedule || '0 * * * *', timezone: cfg.timezone || 'Europe/Berlin' }, 60, 80));
      const rotate = cfg.mode !== 'all' && lines.length > 1;
      if (!rotate) {
        // All messages in order: the runner follows a node's edges one after another.
        lines.forEach((line, i) => {
          const n = nid();
          nodes.push(makeNode(n, 'action_message', `Announcement ${i + 1}`, msgConfig(line), 300, 80 + i * 120));
          edges.push(makeEdge(eid(), nTrigger, n));
        });
        return { nodes, edges };
      }
      // Rotation: a counter goes up by one per run; message i is sent when counter % count == i % count.
      const nCount = nid();
      nodes.push(makeNode(nCount, 'variable', 'Next Announcement', { operation: 'increment', name: 'announcementIndex', value: '1' }, 300, 80));
      edges.push(makeEdge(eid(), nTrigger, nCount));
      lines.forEach((line, i) => {
        const nCond = nid(), nMsg = nid();
        nodes.push(makeNode(nCond, 'condition', `Turn ${i + 1}?`, { expression: `var.announcementIndex % ${lines.length} == ${(i + 1) % lines.length}` }, 540, 80 + i * 120));
        nodes.push(makeNode(nMsg, 'action_message', `Announcement ${i + 1}`, msgConfig(line), 780, 80 + i * 120));
        edges.push(makeEdge(eid(), nCount, nCond), makeEdge(eid(), nCond, nMsg, 'true', 'in'));
      });
      return { nodes, edges };
    },
  },
  {
    id: 'music-schedule',
    name: t('data.botTemplates.items.musicSchedule.name'),
    description: t('data.botTemplates.items.musicSchedule.description'),
    category: 'automation',
    icon: Music,
    configFields: [
      { key: 'botId', label: t('data.botTemplates.items.musicSchedule.fields.botId.label'), type: 'number', placeholder: '1', required: true },
      { key: 'entries', label: t('data.botTemplates.items.musicSchedule.fields.entries.label'), type: 'textarea', placeholder: '06:00 playlist 3\n18:00 radio 2', required: true },
      { key: 'timezone', label: t('data.botTemplates.items.clockChannel.fields.timezone.label'), type: 'select', defaultValue: 'Europe/Berlin', options: TIMEZONE_OPTIONS },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const nodes: any[] = [];
      const edges: any[] = [];
      parseMusicSchedule(cfg.entries).forEach((e, i) => {
        const nTrigger = nid(), nPlay = nid();
        const at = `${String(e.hour).padStart(2, '0')}:${String(e.minute).padStart(2, '0')}`;
        nodes.push(makeNode(nTrigger, 'trigger_cron', `${at}`, { cron: `${e.minute} ${e.hour} * * *`, timezone: cfg.timezone || 'Europe/Berlin' }, 60, 80 + i * 120));
        nodes.push(makeNode(nPlay, 'action_voicePlay', `${e.kind === 'radio' ? 'Station' : 'Playlist'} ${e.id}`, {
          botId: String(cfg.botId || ''), mode: 'switch', ...(e.kind === 'radio' ? { radioStationId: String(e.id) } : { playlistId: String(e.id) }),
        }, 300, 80 + i * 120));
        edges.push(makeEdge(eid(), nTrigger, nPlay));
      });
      return { nodes, edges };
    },
  },

  // ===== MODERATION =====
  {
    id: 'afk-mover',
    name: t('data.botTemplates.items.afkMover.name'),
    description: t('data.botTemplates.items.afkMover.description'),
    category: 'moderation',
    icon: Moon,
    configFields: [
      { key: 'afkChannelId', label: t('data.botTemplates.items.afkMover.fields.afkChannelId.label'), type: 'number', placeholder: '10', required: true },
      { key: 'idleThresholdSeconds', label: t('data.botTemplates.items.afkMover.fields.idleThresholdSeconds.label'), type: 'number', placeholder: '300', required: true },
      { key: 'exemptGroupIds', label: t('data.botTemplates.items.afkMover.fields.exemptGroupIds.label'), type: 'text', placeholder: '6,7' },
      { key: 'exemptChannelIds', label: t('data.botTemplates.items.afkMover.fields.exemptChannelIds.label'), type: 'text', placeholder: '12,15' },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'AFK Check', { cron: '* * * * *' }, 60, 80),
          makeNode(n2, 'action_afkMover', 'Move AFK', { afkChannelId: cfg.afkChannelId, idleThresholdSeconds: cfg.idleThresholdSeconds || '300', exemptGroupIds: cfg.exemptGroupIds || '', exemptChannelIds: cfg.exemptChannelIds || '' }, 300, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'idle-kicker',
    name: t('data.botTemplates.items.idleKicker.name'),
    description: t('data.botTemplates.items.idleKicker.description'),
    category: 'moderation',
    icon: Timer,
    configFields: [
      { key: 'idleThresholdSeconds', label: t('data.botTemplates.items.idleKicker.fields.idleThresholdSeconds.label'), type: 'number', placeholder: '1800', required: true },
      { key: 'reason', label: t('data.botTemplates.items.idleKicker.fields.reason.label'), type: 'text', placeholder: 'Idle timeout' },
      { key: 'exemptGroupIds', label: t('data.botTemplates.items.idleKicker.fields.exemptGroupIds.label'), type: 'text', placeholder: '6,7' },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Idle Check', { cron: '* * * * *' }, 60, 80),
          makeNode(n2, 'action_idleKicker', 'Kick Idle', { idleThresholdSeconds: cfg.idleThresholdSeconds || '1800', reason: cfg.reason || 'Idle timeout', exemptGroupIds: cfg.exemptGroupIds || '' }, 300, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'mute-mover',
    name: t('data.botTemplates.items.muteMover.name'),
    description: t('data.botTemplates.items.muteMover.description'),
    category: 'moderation',
    icon: MicOff,
    configFields: [
      { key: 'afkChannelId', label: t('data.botTemplates.items.muteMover.fields.afkChannelId.label'), type: 'number', placeholder: '10', required: true },
      { key: 'mutedOnly', label: t('data.botTemplates.items.muteMover.fields.mutedOnly.label'), type: 'select', defaultValue: 'any', options: [
        { label: t('data.botTemplates.items.muteMover.fields.mutedOnly.options.0'), value: 'any' },
        { label: t('data.botTemplates.items.muteMover.fields.mutedOnly.options.1'), value: 'input' },
        { label: t('data.botTemplates.items.muteMover.fields.mutedOnly.options.2'), value: 'output' },
      ] },
      { key: 'idleThresholdSeconds', label: t('data.botTemplates.items.muteMover.fields.idleThresholdSeconds.label'), type: 'number', placeholder: '600', required: true },
      { key: 'exemptGroupIds', label: t('data.botTemplates.items.afkMover.fields.exemptGroupIds.label'), type: 'text', placeholder: '6,7' },
      { key: 'exemptChannelIds', label: t('data.botTemplates.items.afkMover.fields.exemptChannelIds.label'), type: 'text', placeholder: '12,15' },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Mute Check', { cron: '* * * * *' }, 60, 80),
          makeNode(n2, 'action_afkMover', 'Move Muted', {
            afkChannelId: cfg.afkChannelId, idleThresholdSeconds: cfg.idleThresholdSeconds || '600', mutedOnly: cfg.mutedOnly || 'any',
            exemptGroupIds: cfg.exemptGroupIds || '', exemptChannelIds: cfg.exemptChannelIds || '',
          }, 300, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'exclusive-groups',
    name: t('data.botTemplates.items.exclusiveGroups.name'),
    description: t('data.botTemplates.items.exclusiveGroups.description'),
    category: 'moderation',
    icon: Layers,
    configFields: [
      { key: 'groupIds', label: t('data.botTemplates.items.exclusiveGroups.fields.groupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '20,21,22' }), required: true },
      { key: 'schedule', label: t('data.botTemplates.items.exclusiveGroups.fields.schedule.label'), type: 'select', defaultValue: '*/5 * * * *', options: [
        { label: t('data.botTemplates.items.exclusiveGroups.fields.schedule.options.0'), value: '* * * * *' },
        { label: t('data.botTemplates.items.exclusiveGroups.fields.schedule.options.1'), value: '*/5 * * * *' },
        { label: t('data.botTemplates.items.exclusiveGroups.fields.schedule.options.2'), value: '0 * * * *' },
      ] },
      { key: 'checkOnJoin', label: t('data.botTemplates.items.exclusiveGroups.fields.checkOnJoin.label'), type: 'select', defaultValue: 'yes', options: [
        { label: t('data.botTemplates.items.exclusiveGroups.fields.checkOnJoin.options.0'), value: 'yes' },
        { label: t('data.botTemplates.items.exclusiveGroups.fields.checkOnJoin.options.1'), value: 'no' },
      ] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const groups = idList(cfg.groupIds);
      const groupIds = groups.join(',');
      const nodes: any[] = [];
      const edges: any[] = [];
      // Every few minutes all members (offline ones too); on connect at once for the client who joined.
      const nCron = nid(), nAll = nid();
      nodes.push(makeNode(nCron, 'trigger_cron', 'Group Check', { cron: cfg.schedule || '*/5 * * * *' }, 60, 80));
      nodes.push(makeNode(nAll, 'action_exclusiveGroups', 'Keep One Group', { groupIds }, 300, 80));
      edges.push(makeEdge(eid(), nCron, nAll));
      if (cfg.checkOnJoin !== 'no') {
        const nJoin = nid(), nTwo = nid(), nOne = nid();
        const sum = groups.length ? groups.map((g) => `hasGroup(event.client_servergroups,'${g}')`).join(' + ') : '0';
        nodes.push(makeNode(nJoin, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 60, 240));
        nodes.push(makeNode(nTwo, 'condition', 'In Two or More?', { expression: `event.client_type == 0 and (${sum}) >= 2` }, 300, 240));
        nodes.push(makeNode(nOne, 'action_exclusiveGroups', 'Keep One (Joiner)', { groupIds, onlyTriggeringClient: true }, 540, 240));
        edges.push(makeEdge(eid(), nJoin, nTwo), makeEdge(eid(), nTwo, nOne, 'true', 'in'));
      }
      return { nodes, edges };
    },
  },
  {
    id: 'inactive-channels',
    name: t('data.botTemplates.items.inactiveChannels.name'),
    description: t('data.botTemplates.items.inactiveChannels.description'),
    category: 'moderation',
    icon: FolderX,
    configFields: [
      { key: 'parentChannelIds', label: t('data.botTemplates.items.inactiveChannels.fields.parentChannelIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '19,20' }), required: true },
      { key: 'inactiveDays', label: t('data.botTemplates.items.inactiveChannels.fields.inactiveDays.label'), type: 'number', defaultValue: '30', required: true },
      { key: 'protectedChannelIds', label: t('data.botTemplates.items.inactiveChannels.fields.protectedChannelIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '21,22' }) },
      { key: 'includePermanent', label: t('data.botTemplates.items.inactiveChannels.fields.includePermanent.label'), type: 'select', defaultValue: 'no', options: [
        { label: t('data.botTemplates.items.inactiveChannels.fields.includePermanent.options.0'), value: 'no' },
        { label: t('data.botTemplates.items.inactiveChannels.fields.includePermanent.options.1'), value: 'yes' },
      ] },
      { key: 'mode', label: t('data.botTemplates.cleanupMode.label'), type: 'select', defaultValue: 'dryRun', options: [
        { label: t('data.botTemplates.cleanupMode.options.0'), value: 'dryRun' },
        { label: t('data.botTemplates.cleanupMode.options.1'), value: 'delete' },
      ] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      // Hourly: the stored last use per channel then misses at most an hour around a server restart.
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Every Hour', { cron: '0 * * * *' }, 60, 80),
          makeNode(n2, 'action_inactiveChannels', 'Clean Inactive Channels', {
            parentChannelIds: idList(cfg.parentChannelIds).join(','), inactiveDays: cfg.inactiveDays || '30',
            protectedChannelIds: idList(cfg.protectedChannelIds).join(','), includePermanent: cfg.includePermanent === 'yes', dryRun: cfg.mode !== 'delete',
          }, 300, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'inactive-clients',
    name: t('data.botTemplates.items.inactiveClients.name'),
    description: t('data.botTemplates.items.inactiveClients.description'),
    category: 'moderation',
    icon: UserMinus,
    configFields: [
      { key: 'inactiveDays', label: t('data.botTemplates.items.inactiveClients.fields.inactiveDays.label'), type: 'number', defaultValue: '180', required: true },
      { key: 'exemptGroupIds', label: t('data.botTemplates.items.inactiveClients.fields.exemptGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6,7' }), required: true },
      { key: 'mode', label: t('data.botTemplates.cleanupMode.label'), type: 'select', defaultValue: 'dryRun', options: [
        { label: t('data.botTemplates.cleanupMode.options.0'), value: 'dryRun' },
        { label: t('data.botTemplates.cleanupMode.options.1'), value: 'delete' },
      ] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_cron', 'Daily 04:00', { cron: '0 4 * * *' }, 60, 80),
          makeNode(n2, 'action_inactiveClients', 'Clean Inactive Clients', {
            inactiveDays: cfg.inactiveDays || '180', exemptGroupIds: idList(cfg.exemptGroupIds).join(','), dryRun: cfg.mode !== 'delete',
          }, 300, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'anti-flood',
    name: t('data.botTemplates.items.antiFlood.name'),
    description: t('data.botTemplates.items.antiFlood.description'),
    category: 'moderation',
    icon: Gauge,
    configFields: [
      { key: 'watch', label: t('data.botTemplates.items.antiFlood.fields.watch.label'), type: 'select', defaultValue: 'both', options: [
        { label: t('data.botTemplates.items.antiFlood.fields.watch.options.0'), value: 'both' },
        { label: t('data.botTemplates.items.antiFlood.fields.watch.options.1'), value: 'hopping' },
        { label: t('data.botTemplates.items.antiFlood.fields.watch.options.2'), value: 'chat' },
      ] },
      { key: 'hopLimit', label: t('data.botTemplates.items.antiFlood.fields.hopLimit.label'), type: 'number', defaultValue: '5', required: true },
      { key: 'hopWindow', label: t('data.botTemplates.items.antiFlood.fields.hopWindow.label'), type: 'number', defaultValue: '20', required: true },
      { key: 'chatLimit', label: t('data.botTemplates.items.antiFlood.fields.chatLimit.label'), type: 'number', defaultValue: '5', required: true },
      { key: 'chatWindow', label: t('data.botTemplates.items.antiFlood.fields.chatWindow.label'), type: 'number', defaultValue: '10', required: true },
      { key: 'action', label: t('data.botTemplates.items.antiFlood.fields.action.label'), type: 'select', defaultValue: 'warn', options: [
        { label: t('data.botTemplates.items.antiFlood.fields.action.options.0'), value: 'warn' },
        { label: t('data.botTemplates.items.antiFlood.fields.action.options.1'), value: 'kick' },
        { label: t('data.botTemplates.items.antiFlood.fields.action.options.2'), value: 'ban' },
      ] },
      { key: 'banMinutes', label: t('data.botTemplates.items.antiFlood.fields.banMinutes.label'), type: 'number', defaultValue: '10', required: true, indent: 1, conditions: [{ field: 'action', value: 'ban' }] },
      { key: 'message', label: t('data.botTemplates.items.antiFlood.fields.message.label'), type: 'text', defaultValue: 'Please slow down.' },
      { key: 'exemptGroupIds', label: t('data.botTemplates.items.antiFlood.fields.exemptGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6,7' }) },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const nodes: any[] = [];
      const edges: any[] = [];
      const exempt = idList(cfg.exemptGroupIds);
      const message = cfg.message || 'Please slow down.';
      // One branch per watched behaviour: the top row filters and counts, the row below acts on whoever is over the limit.
      const branch = (y: number, what: string, trigger: { label: string; eventName: string }, filter: { label: string; expression: string },
        limit: string, window: string, key: string, clid: string) => {
        const nT = nid(), nF = nid(), nRl = nid(), nInfo = nid(), nOk = nid(), nLog = nid(), nAct = nid();
        const store = `flood${what}`;
        const groups = `temp.${store}[0].client_servergroups`;
        nodes.push(makeNode(nT, 'trigger_event', trigger.label, { eventName: trigger.eventName }, 60, y));
        nodes.push(makeNode(nF, 'condition', filter.label, { expression: filter.expression }, 300, y));
        nodes.push(makeNode(nRl, 'rateLimit', `${what} Within Limit?`, { key, limit: limit || '5', windowSeconds: window || '10' }, 540, y));
        nodes.push(makeNode(nInfo, 'action_webquery', `Get ${what} Client`, { command: 'clientinfo', params: { clid }, storeAs: store }, 780, y + 160));
        nodes.push(makeNode(nOk, 'condition', 'Not Exempt?', {
          // Query clients (this manager's own connections among them) and exempt groups are never acted on.
          // A stored result keeps TeamSpeak's text values (unlike event.*), hence '0'.
          expression: `temp.${store}[0].client_type == '0'${exempt.length ? ` and not (${anyGroup(groups, exempt)})` : ''}`,
        }, 1020, y + 160));
        const who = (field: string) => '{{temp.' + store + '.0.' + field + '}}';
        nodes.push(makeNode(nLog, 'log', `Log ${what}`, { level: 'warn', message: `Anti-Flood (${what.toLowerCase()}): ${who('client_nickname')} (${who('client_unique_identifier')}) went over ${limit || '5'} in ${window || '10'} s` }, 1260, y + 160));
        const act = cfg.action === 'kick'
          ? makeNode(nAct, 'action_webquery', 'Kick', { command: 'clientkick', params: { clid, reasonid: '5', reasonmsg: message } }, 1500, y + 160)
          : cfg.action === 'ban'
            ? makeNode(nAct, 'action_webquery', 'Ban', { command: 'banclient', params: { clid, time: String((Number.parseInt(cfg.banMinutes) || 10) * 60), banreason: message } }, 1500, y + 160)
            : makeNode(nAct, 'action_webquery', 'Warn', { command: 'clientpoke', params: { clid, msg: message } }, 1500, y + 160);
        nodes.push(act);
        edges.push(makeEdge(eid(), nT, nF), makeEdge(eid(), nF, nRl, 'true', 'in'), makeEdge(eid(), nRl, nInfo, 'false', 'in'),
          makeEdge(eid(), nInfo, nOk), makeEdge(eid(), nOk, nLog, 'true', 'in'), makeEdge(eid(), nLog, nAct));
      };
      const watch = cfg.watch || 'both';
      if (watch !== 'chat') {
        branch(80, 'Hopping', { label: 'Client Moved', eventName: 'notifyclientmoved' }, { label: 'Moved Themselves?', expression: 'event.reasonid == 0' },
          cfg.hopLimit, cfg.hopWindow, '{{event.clid}}', '{{event.clid}}');
      }
      if (watch !== 'hopping') {
        branch(watch === 'chat' ? 80 : 480, 'Chat', { label: 'Text Message', eventName: 'notifytextmessage' }, { label: 'Server Chat?', expression: 'event.targetmode == 3' },
          cfg.chatLimit, cfg.chatWindow, '{{event.invokeruid}}', '{{event.invokerid}}');
      }
      return { nodes, edges };
    },
  },
  {
    id: 'bad-name-checker',
    name: t('data.botTemplates.items.badNameChecker.name'),
    description: t('data.botTemplates.items.badNameChecker.description'),
    category: 'moderation',
    icon: Shield,
    configFields: [
      { key: 'badWords', label: t('data.botTemplates.items.badNameChecker.fields.badWords.label'), type: 'text', placeholder: 'admin,moderator,test', required: true },
      { key: 'reason', label: t('data.botTemplates.items.badNameChecker.fields.reason.label'), type: 'text', placeholder: 'Forbidden nickname' },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const words = (cfg.badWords || '').split(',').map(w => w.trim().toLowerCase()).filter(Boolean);
      // Build expression: contains(lower(event.client_nickname),'word1') or contains(...)
      const expr = words.length > 0
        ? words.map(w => `contains(lower(event.client_nickname),'${w}')`).join(' or ')
        : "contains(lower(event.client_nickname),'admin')";

      const n1 = nid(), n2 = nid(), n3 = nid(), n4 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 60, 80),
          makeNode(n2, 'condition', 'Is Human?', { expression: 'event.client_type == 0' }, 300, 80),
          makeNode(n3, 'condition', 'Bad Name?', { expression: expr }, 540, 80),
          makeNode(n4, 'action_kick', 'Kick Bad Name', { reasonid: '5', reason: cfg.reason || 'Forbidden nickname' }, 780, 80),
        ],
        edges: [
          makeEdge(eid(), n1, n2),
          makeEdge(eid(), n2, n3, 'true', 'in'),
          makeEdge(eid(), n3, n4, 'true', 'in'),
        ],
      };
    },
  },
  {
    id: 'group-protector',
    name: t('data.botTemplates.items.groupProtector.name'),
    description: t('data.botTemplates.items.groupProtector.description'),
    category: 'moderation',
    icon: Shield,
    configFields: [
      { key: 'protectedGroupId', label: t('data.botTemplates.items.groupProtector.fields.protectedGroupId.label'), type: 'number', placeholder: '8', required: true },
      { key: 'allowedGroupId', label: t('data.botTemplates.items.groupProtector.fields.allowedGroupId.label'), type: 'number', placeholder: '10', required: true },
      { key: 'action', label: t('data.botTemplates.items.groupProtector.fields.action.label'), type: 'select', defaultValue: 'kick', options: [{ label: t('data.botTemplates.items.groupProtector.fields.action.options.0'), value: 'kick' }, { label: t('data.botTemplates.items.groupProtector.fields.action.options.1'), value: 'remove' }] },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid(), n3 = nid(), n4 = nid();
      const actionNode = cfg.action === 'remove'
        ? makeNode(n4, 'action_groupRemove', 'Remove Group', { groupId: cfg.protectedGroupId }, 780, 80)
        : makeNode(n4, 'action_kick', 'Kick Intruder', { reasonid: '5', reason: 'Unauthorized group' }, 780, 80);

      return {
        nodes: [
          makeNode(n1, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 60, 80),
          makeNode(n2, 'condition', 'Has Protected?', { expression: `contains(event.client_servergroups,'${cfg.protectedGroupId}')` }, 300, 80),
          makeNode(n3, 'condition', 'Missing Auth?', { expression: `contains(event.client_servergroups,'${cfg.allowedGroupId}') == 0` }, 540, 80),
          actionNode,
        ],
        edges: [
          makeEdge(eid(), n1, n2),
          makeEdge(eid(), n2, n3, 'true', 'in'),
          makeEdge(eid(), n3, n4, 'true', 'in'),
        ],
      };
    },
  },

  {
    id: 'recording-guard',
    name: t('data.botTemplates.items.recordingGuard.name'),
    description: t('data.botTemplates.items.recordingGuard.description'),
    category: 'moderation',
    icon: CircleDot,
    variablesHint: t('data.botTemplates.items.recordingGuard.variablesHint', { returnObjects: true }) as string[],
    configFields: [
      { key: 'warnMessage', label: t('data.botTemplates.items.recordingGuard.fields.warnMessage.label'), type: 'text', defaultValue: 'Recording is not allowed on this server. Please stop recording.' },
      { key: 'notifyGroupIds', label: t('data.botTemplates.items.recordingGuard.fields.notifyGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6,7' }) },
      { key: 'notifyMessage', label: t('data.botTemplates.items.recordingGuard.fields.notifyMessage.label'), type: 'text', defaultValue: '{{event.client_nickname}} started recording in channel {{event.cid}}.', indent: 1 },
      { key: 'action', label: t('data.botTemplates.items.recordingGuard.fields.action.label'), type: 'select', defaultValue: 'none', options: [
        { label: t('data.botTemplates.items.recordingGuard.fields.action.options.0'), value: 'none' },
        { label: t('data.botTemplates.items.recordingGuard.fields.action.options.1'), value: 'kick' },
      ] },
      { key: 'kickReason', label: t('data.botTemplates.items.recordingGuard.fields.kickReason.label'), type: 'text', defaultValue: 'Recording is not allowed', indent: 1, conditions: [{ field: 'action', value: 'kick' }] },
      { key: 'excludeGroupIds', label: t('data.botTemplates.items.recordingGuard.fields.excludeGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6,9' }) },
      { key: 'excludeChannelIds', label: t('data.botTemplates.items.recordingGuard.fields.excludeChannelIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '12' }) },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const nodes: any[] = [];
      const edges: any[] = [];
      const nTrigger = nid();
      nodes.push(makeNode(nTrigger, 'trigger_recording', 'Recording Started', {
        recordingEvent: 'started', excludeServerGroups: cfg.excludeGroupIds || '', excludeChannels: cfg.excludeChannelIds || '',
      }, 60, 80));
      // The runner follows a node's edges one after another, in this order: the client is warned
      // (and kicked) first, while still online; then the log; the pokes last, because a poke that
      // fails (TeamSpeak refuses the default group) ends the run.
      let last = nTrigger;
      if (cfg.warnMessage) {
        const n = nid();
        nodes.push(makeNode(n, 'action_message', 'Warn Client', { targetMode: 'client', message: cfg.warnMessage }, 300, 80));
        edges.push(makeEdge(eid(), last, n));
        last = n;
      }
      if (cfg.action === 'kick') {
        const n = nid();
        nodes.push(makeNode(n, 'action_kick', 'Kick Recorder', { reasonid: '5', reason: cfg.kickReason || 'Recording is not allowed' }, last === nTrigger ? 300 : 540, 80));
        edges.push(makeEdge(eid(), last, n));
      }
      const nLog = nid();
      nodes.push(makeNode(nLog, 'log', 'Log Recording', { level: 'warn', message: 'Recording started: {{event.client_nickname}} ({{event.client_unique_identifier}}) in channel {{event.cid}}' }, 300, 220));
      edges.push(makeEdge(eid(), nTrigger, nLog));
      const groups = String(cfg.notifyGroupIds || '').split(',').map((g) => g.trim()).filter(Boolean);
      let prev = nTrigger;
      groups.forEach((g, i) => {
        const n = nid();
        nodes.push(makeNode(n, 'action_pokeGroup', `Notify Team (${g})`, { groupId: g, message: cfg.notifyMessage || '{{event.client_nickname}} started recording.' }, 300 + i * 240, 360));
        edges.push(makeEdge(eid(), prev, n));
        prev = n;
      });
      return { nodes, edges };
    },
  },
  {
    id: 'sticky-channel',
    name: t('data.botTemplates.items.stickyChannel.name'),
    description: t('data.botTemplates.items.stickyChannel.description'),
    category: 'moderation',
    icon: Pin,
    configFields: [
      { key: 'groupIds', label: t('data.botTemplates.items.stickyChannel.fields.groupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '15' }), required: true },
      { key: 'channelId', label: t('data.botTemplates.items.stickyChannel.fields.channelId.label'), type: 'number', placeholder: '30', required: true },
      { key: 'message', label: t('data.botTemplates.items.stickyChannel.fields.message.label'), type: 'text', defaultValue: 'You have to stay in this channel.' },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const groups = idList(cfg.groupIds);
      const cid = String(cfg.channelId || '').trim().replace(/\D/g, '') || '0';
      const inGroup = (expr: string) => (groups.length ? anyGroup(expr, groups) : '0');
      const nodes: any[] = [];
      const edges: any[] = [];
      const addMessage = (after: string, x: number, y: number) => {
        if (!cfg.message) return;
        const n = nid();
        nodes.push(makeNode(n, 'action_message', 'Tell Client', { targetMode: 'client', message: cfg.message }, x, y));
        edges.push(makeEdge(eid(), after, n));
      };
      // Row 1, someone left the channel: the move event carries no groups, clientinfo has them.
      // The flow's own move back lands in the channel, so the first condition stops there (no loop).
      const nMoved = nid(), nLeft = nid(), nInfo = nid(), nSticky = nid(), nBack = nid();
      nodes.push(makeNode(nMoved, 'trigger_event', 'Client Moved', { eventName: 'notifyclientmoved' }, 60, 80));
      nodes.push(makeNode(nLeft, 'condition', 'Outside the Channel?', { expression: `event.ctid != ${cid}` }, 300, 80));
      nodes.push(makeNode(nInfo, 'action_webquery', 'Get Client Groups', { command: 'clientinfo', params: { clid: '{{event.clid}}' }, storeAs: 'stickyClient' }, 540, 80));
      nodes.push(makeNode(nSticky, 'condition', 'In Sticky Group?', { expression: inGroup('temp.stickyClient[0].client_servergroups') }, 780, 80));
      nodes.push(makeNode(nBack, 'action_move', 'Move Back', { channelId: cid }, 1020, 80));
      edges.push(makeEdge(eid(), nMoved, nLeft), makeEdge(eid(), nLeft, nInfo, 'true', 'in'), makeEdge(eid(), nInfo, nSticky), makeEdge(eid(), nSticky, nBack, 'true', 'in'));
      addMessage(nBack, 1260, 80);
      // Row 2, someone connects outside the channel: the join event has the groups already.
      const nEnter = nid(), nEnterCheck = nid(), nEnterMove = nid();
      nodes.push(makeNode(nEnter, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 60, 260));
      nodes.push(makeNode(nEnterCheck, 'condition', 'Sticky, Joined Elsewhere?', { expression: `event.client_type == 0 and event.ctid != ${cid} and (${inGroup('event.client_servergroups')})` }, 300, 260));
      nodes.push(makeNode(nEnterMove, 'action_move', 'Move In', { channelId: cid }, 540, 260));
      edges.push(makeEdge(eid(), nEnter, nEnterCheck), makeEdge(eid(), nEnterCheck, nEnterMove, 'true', 'in'));
      addMessage(nEnterMove, 780, 260);
      return { nodes, edges };
    },
  },
  {
    id: 'bad-channel-name',
    name: t('data.botTemplates.items.badChannelName.name'),
    description: t('data.botTemplates.items.badChannelName.description'),
    category: 'moderation',
    icon: ShieldAlert,
    variablesHint: t('data.botTemplates.items.badChannelName.variablesHint', { returnObjects: true }) as string[],
    configFields: [
      { key: 'badWords', label: t('data.botTemplates.items.badChannelName.fields.badWords.label'), type: 'text', placeholder: 'admin,support,nazi', required: true },
      { key: 'action', label: t('data.botTemplates.items.badChannelName.fields.action.label'), type: 'select', defaultValue: 'report', options: [
        { label: t('data.botTemplates.items.badChannelName.fields.action.options.0'), value: 'report' },
        { label: t('data.botTemplates.items.badChannelName.fields.action.options.1'), value: 'rename' },
        { label: t('data.botTemplates.items.badChannelName.fields.action.options.2'), value: 'delete' },
      ] },
      { key: 'renameTo', label: t('data.botTemplates.items.badChannelName.fields.renameTo.label'), type: 'text', defaultValue: 'Channel {{event.cid}}', required: true, indent: 1, conditions: [{ field: 'action', value: 'rename' }] },
      { key: 'warnMessage', label: t('data.botTemplates.items.badChannelName.fields.warnMessage.label'), type: 'text', defaultValue: 'This channel name is not allowed on this server.' },
      { key: 'notifyGroupIds', label: t('data.botTemplates.items.badChannelName.fields.notifyGroupIds.label'), type: 'text', placeholder: t('data.botTemplates.examplePlaceholder', { value: '6' }) },
      { key: 'notifyMessage', label: t('data.botTemplates.items.badChannelName.fields.notifyMessage.label'), type: 'text', defaultValue: 'Forbidden channel name "{{event.channel_name}}" (channel {{event.cid}}) by {{event.invokername}}.', indent: 1 },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const words = String(cfg.badWords || '').split(',').map((w) => w.trim().toLowerCase().replace(/['\\]/g, '')).filter(Boolean);
      // An edit event carries channel_name only when the name changed - "event.channel_name and" skips the others.
      const expr = words.length
        ? `event.channel_name and (${words.map((w) => `contains(lower(event.channel_name),'${w}')`).join(' or ')})`
        : '0';
      const nodes: any[] = [];
      const edges: any[] = [];
      const nCreated = nid(), nEdited = nid(), nBad = nid(), nLog = nid();
      nodes.push(makeNode(nCreated, 'trigger_event', 'Channel Created', { eventName: 'notifychannelcreated' }, 60, 80));
      nodes.push(makeNode(nEdited, 'trigger_event', 'Channel Edited', { eventName: 'notifychanneledited' }, 60, 240));
      nodes.push(makeNode(nBad, 'condition', 'Forbidden Name?', { expression: expr }, 300, 160));
      edges.push(makeEdge(eid(), nCreated, nBad), makeEdge(eid(), nEdited, nBad));
      // Edge order = run order, and a failing step ends the run: the log first, then the action,
      // then the pokes (TeamSpeak refuses a poke to the default group), the warning last - a
      // channel named by a query login cannot get a private message ("invalid client type").
      let y = 40;
      const row = () => { const cur = y; y += 120; return cur; };
      nodes.push(makeNode(nLog, 'log', 'Log Name', { level: 'warn', message: `Forbidden channel name "{{event.channel_name}}" (cid {{event.cid}}) by {{event.invokername}} ({{event.invokeruid}}), action: ${cfg.action || 'report'}` }, 540, row()));
      edges.push(makeEdge(eid(), nBad, nLog, 'true', 'in'));
      if (cfg.action === 'rename' || cfg.action === 'delete') {
        const n = nid();
        nodes.push(cfg.action === 'rename'
          ? makeNode(n, 'action_channelEdit', 'Rename Channel', { channelId: '{{event.cid}}', channel_name: cfg.renameTo || 'Channel {{event.cid}}' }, 540, row())
          : makeNode(n, 'action_channelDelete', 'Delete Channel', { channelId: '{{event.cid}}', force: true }, 540, row()));
        edges.push(makeEdge(eid(), nBad, n, 'true', 'in'));
      }
      const notify = idList(cfg.notifyGroupIds);
      if (notify.length) {
        const pokeY = row();
        let prev = nBad;
        let port: string | undefined = 'true';
        notify.forEach((g, i) => {
          const n = nid();
          nodes.push(makeNode(n, 'action_pokeGroup', `Poke Group ${g}`, { groupId: g, message: cfg.notifyMessage || 'Forbidden channel name "{{event.channel_name}}" (channel {{event.cid}}).' }, 540 + i * 240, pokeY));
          edges.push(makeEdge(eid(), prev, n, port, 'in'));
          prev = n;
          port = undefined;
        });
      }
      if (cfg.warnMessage) {
        const n = nid(), nNoWarn = nid();
        const warnY = row();
        nodes.push(makeNode(n, 'action_message', 'Warn Creator', { targetMode: 'client', target: '{{event.invokerid}}', message: cfg.warnMessage }, 540, warnY));
        // Error branch: the run still ends "completed" when the name came from a query login (e.g. this manager).
        nodes.push(makeNode(nNoWarn, 'log', 'Warning Not Delivered', { level: 'info', message: 'Warning not delivered to {{event.invokername}} (a query login cannot get private messages)' }, 780, warnY + 120));
        edges.push(makeEdge(eid(), nBad, n, 'true', 'in'), makeEdge(eid(), n, nNoWarn, 'error', 'in'));
      }
      return { nodes, edges };
    },
  },

  // ===== INTEGRATION =====
  {
    id: 'webhook-server-message',
    name: t('data.botTemplates.items.webhookServerMessage.name'),
    description: t('data.botTemplates.items.webhookServerMessage.description'),
    category: 'integration',
    icon: Webhook,
    configFields: [
      { key: 'path', label: t('data.botTemplates.items.webhookServerMessage.fields.path.label'), type: 'text', placeholder: 'server-notify', required: true },
      { key: 'secret', label: t('data.botTemplates.items.webhookServerMessage.fields.secret.label'), type: 'text', placeholder: 'my-secret-key', required: true },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_webhook', 'Incoming Webhook', { path: cfg.path || 'server-notify', method: 'POST', secret: cfg.secret || '' }, 60, 80),
          makeNode(n2, 'action_message', 'Broadcast Message', { targetMode: 'server', message: '[Webhook] {{event.webhook_body}}' }, 340, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'webhook-group-assign',
    name: t('data.botTemplates.items.webhookGroupAssign.name'),
    description: t('data.botTemplates.items.webhookGroupAssign.description'),
    category: 'integration',
    icon: Webhook,
    configFields: [
      { key: 'path', label: t('data.botTemplates.items.webhookGroupAssign.fields.path.label'), type: 'text', placeholder: 'verify-user', required: true },
      { key: 'groupId', label: t('data.botTemplates.items.webhookGroupAssign.fields.groupId.label'), type: 'text', placeholder: '42', required: true },
      { key: 'secret', label: t('data.botTemplates.items.webhookGroupAssign.fields.secret.label'), type: 'text', placeholder: 'my-secret-key', required: true },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid(), n3 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_webhook', 'Verification Webhook', { path: cfg.path || 'verify-user', method: 'POST', secret: cfg.secret || '' }, 60, 80),
          makeNode(n2, 'action_webquery', 'Add to Group', { command: 'servergroupaddclient', params: { sgid: cfg.groupId, cldbid: '{{event.webhook_body.cldbid}}' } }, 340, 80),
          makeNode(n3, 'log', 'Log Result', { level: 'info', message: `Assigned group ${cfg.groupId} to cldbid {{event.webhook_body.cldbid}}` }, 600, 80),
        ],
        edges: [makeEdge(eid(), n1, n2), makeEdge(eid(), n2, n3)],
      };
    },
  },
  {
    id: 'webhook-channel-rename',
    name: t('data.botTemplates.items.webhookChannelRename.name'),
    description: t('data.botTemplates.items.webhookChannelRename.description'),
    category: 'integration',
    icon: Webhook,
    configFields: [
      { key: 'path', label: t('data.botTemplates.items.webhookChannelRename.fields.path.label'), type: 'text', placeholder: 'update-status', required: true },
      { key: 'channelId', label: t('data.botTemplates.items.webhookChannelRename.fields.channelId.label'), type: 'text', placeholder: '42', required: true },
      { key: 'nameTemplate', label: t('data.botTemplates.items.webhookChannelRename.fields.nameTemplate.label'), type: 'text', placeholder: '[STATUS] {{event.webhook_body.status}}', required: true },
      { key: 'secret', label: t('data.botTemplates.items.webhookChannelRename.fields.secret.label'), type: 'text', placeholder: 'my-secret-key', required: true },
    ],
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid();
      return {
        nodes: [
          makeNode(n1, 'trigger_webhook', 'Status Webhook', { path: cfg.path || 'update-status', method: 'POST', secret: cfg.secret || '' }, 60, 80),
          makeNode(n2, 'action_channelEdit', 'Update Channel', { channelId: cfg.channelId, params: { channel_name: cfg.nameTemplate || '[STATUS] {{event.webhook_body.status}}' } }, 340, 80),
        ],
        edges: [makeEdge(eid(), n1, n2)],
      };
    },
  },
  {
    id: 'anti-vpn',
    name: t('data.botTemplates.items.antiVpn.name'),
    description: t('data.botTemplates.items.antiVpn.description'),
    category: 'integration',
    icon: Globe,
    configFields: [
      { key: 'provider', label: t('data.botTemplates.items.antiVpn.fields.provider.label'), type: 'select', defaultValue: 'vpnapi', options: [
        { label: 'vpnapi.io', value: 'vpnapi' },
        { label: 'VPNDetection', value: 'vpndetection' },
        { label: 'proxycheck.io', value: 'proxycheck' },
        { label: t('data.botTemplates.items.antiVpn.fields.provider.custom'), value: 'custom' },
      ] },
      { key: 'apiSecret', label: t('data.botTemplates.items.antiVpn.fields.apiSecret.label'), type: 'text', placeholder: 'vpn-api-key', indent: 1, conditions: [{ field: 'provider', value: 'vpnapi' }] },
      { key: 'apiSecret', label: t('data.botTemplates.items.antiVpn.fields.apiSecret.label'), type: 'text', placeholder: 'vpn-api-key', indent: 1, conditions: [{ field: 'provider', value: 'vpndetection' }] },
      { key: 'apiSecret', label: t('data.botTemplates.items.antiVpn.fields.apiSecret.label'), type: 'text', placeholder: 'vpn-api-key', indent: 1, conditions: [{ field: 'provider', value: 'proxycheck' }] },
      { key: 'apiUrl', label: t('data.botTemplates.items.antiVpn.fields.apiUrl.label'), type: 'text', placeholder: 'https://example.com/api/{{ip}}?key={{secret.vpn-api-key}}', required: true, indent: 1, conditions: [{ field: 'provider', value: 'custom' }] },
      { key: 'condition', label: t('data.botTemplates.items.antiVpn.fields.condition.label'), type: 'text', placeholder: 'temp.vpn.is_vpn == true', required: true, indent: 1, conditions: [{ field: 'provider', value: 'custom' }] },
      { key: 'action', label: t('data.botTemplates.items.antiVpn.fields.action.label'), type: 'select', defaultValue: 'kick', options: [{ label: t('data.botTemplates.items.antiVpn.fields.action.options.0'), value: 'kick' }, { label: t('data.botTemplates.items.antiVpn.fields.action.options.1'), value: 'ban' }] },
    ],
    // Flows built before the provider choice stored only apiUrl: reopen them as a custom provider with the old condition.
    migrateConfig: (stored) => (stored.provider || !stored.apiUrl ? stored : { ...stored, provider: 'custom', condition: ANTI_VPN_LEGACY_CONDITION }),
    flowDataFactory: (cfg) => {
      resetIds();
      const n1 = nid(), n2 = nid(), n3 = nid(), n4 = nid(), n5 = nid(), n6 = nid();
      const provider = ANTI_VPN_PROVIDERS[cfg.provider] ?? (cfg.provider === 'custom' ? null : ANTI_VPN_PROVIDERS.vpnapi);
      const secret = (cfg.apiSecret || '').trim();
      const request = provider
        ? { url: provider.url + (secret && provider.keyParam ? `${provider.url.includes('?') ? '&' : '?'}${provider.keyParam}={{secret.${secret}}}` : ''),
            ...(secret && provider.keyHeader && { headers: { [provider.keyHeader]: `{{secret.${secret}}}` } }) }
        : { url: cfg.apiUrl || '' };
      // The join event carries no IP address; clientinfo has it (connection_client_ip).
      request.url = request.url.replace('{{ip}}', '{{temp.clientInfo.0.connection_client_ip}}');
      // Main line in the middle row; a true branch goes to the row above, Answer OK?'s false branch to the one below.
      // A built-in provider checks the answer first (Answer OK?), which moves Is VPN? and the action one column right.
      const x = provider ? 1260 : 1020;
      const nodes = [
        makeNode(n1, 'trigger_event', 'Client Enter', { eventName: 'notifycliententerview' }, 60, 170),
        makeNode(n2, 'condition', 'Is Human?', { expression: 'event.client_type == 0' }, 300, 170),
        makeNode(n6, 'action_webquery', 'Get Client IP', { command: 'clientinfo', params: { clid: '{{event.clid}}' }, storeAs: 'clientInfo' }, 540, 170),
        makeNode(n3, 'action_httpRequest', 'Check VPN API', { ...request, method: 'GET', storeAs: 'vpn' }, 780, 170),
        makeNode(n4, 'condition', 'Is VPN?', { expression: provider ? provider.condition : cfg.condition || ANTI_VPN_LEGACY_CONDITION }, x, provider ? 80 : 170),
        cfg.action === 'ban'
          ? makeNode(n5, 'action_ban', 'Ban VPN', { time: 3600, reason: 'VPN detected' }, x + 240, 80)
          : makeNode(n5, 'action_kick', 'Kick VPN', { reasonid: '5', reason: 'VPN detected' }, x + 240, 80),
      ];
      const edges = [
        makeEdge(eid(), n1, n2),
        makeEdge(eid(), n2, n6, 'true', 'in'),
        makeEdge(eid(), n6, n3),
        makeEdge(eid(), n4, n5, 'true', 'in'),
      ];
      if (!provider) {
        edges.push(makeEdge(eid(), n3, n4));
        return { nodes, edges };
      }
      // An answer without the provider's field (an error text, a changed format) lets the client in, but says so in the log.
      const n7 = nid(), n8 = nid();
      nodes.push(
        makeNode(n7, 'condition', 'Answer OK?', { expression: provider.answered }, 1020, 170),
        makeNode(n8, 'log', 'Unexpected Answer', { level: 'warn', message: 'Anti-VPN: unexpected answer from the provider, {{event.client_nickname}} was let in' }, 1260, 260),
      );
      edges.push(makeEdge(eid(), n3, n7), makeEdge(eid(), n7, n4, 'true', 'in'), makeEdge(eid(), n7, n8, 'false', 'in'));
      return { nodes, edges };
    },
  },
]; }

export function getTemplateCategories(t: TFunction) {
  return [
    { id: 'info-channels', label: t('data.botTemplates.categories.infoChannels.label'), description: t('data.botTemplates.categories.infoChannels.description') },
    { id: 'moderation', label: t('data.botTemplates.categories.moderation.label'), description: t('data.botTemplates.categories.moderation.description') },
    { id: 'automation', label: t('data.botTemplates.categories.automation.label'), description: t('data.botTemplates.categories.automation.description') },
    { id: 'integration', label: t('data.botTemplates.categories.integration.label'), description: t('data.botTemplates.categories.integration.description') },
  ];
}
