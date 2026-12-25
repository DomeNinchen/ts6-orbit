// REST API Types between Frontend <-> Backend

// Auth
export interface LoginRequest {
  username: string;
  password: string;
}

export interface RefreshRequest {
  refreshToken: string;
}

export interface RefreshResponse {
  accessToken: string;
  refreshToken: string;
}

// Server Connection Config
export interface ServerConfig {
  id: number;
  name: string;
  host: string;
  webqueryPort: number;
  useHttps: boolean;
  sshPort: number;
  hasSshCredentials: boolean;
  enabled: boolean;
  createdAt: string;
}

export interface CreateServerConfig {
  name: string;
  host: string;
  webqueryPort: number;
  apiKey: string;
  useHttps: boolean;
  sshPort: number;
  sshUsername?: string;
  sshPassword?: string;
}

export interface UpdateServerConfig {
  name?: string;
  host?: string;
  webqueryPort?: number;
  apiKey?: string;
  useHttps?: boolean;
  sshPort?: number;
  sshUsername?: string;
  sshPassword?: string;
  enabled?: boolean;
}

// Dashboard
export interface DashboardData {
  serverName: string;
  platform: string;
  version: string;
  /** Real users, minus whoever the admin's dashboard filter leaves out (see OnlineCountFilter). */
  onlineUsers: number;
  /** Every connected voice client, filter or not - what occupies slots. */
  slotsUsed: number;
  maxClients: number;
  uptime: number;
  channelCount: number;
  bandwidth: {
    incoming: number;
    outgoing: number;
  };
  packetloss: number;
  ping: number;
}

// Channel operations
export interface CreateChannelRequest {
  channel_name: string;
  channel_topic?: string;
  channel_description?: string;
  channel_password?: string;
  cpid?: number;
  channel_order?: number;
  channel_codec?: number;
  channel_codec_quality?: number;
  channel_maxclients?: number;
  channel_maxfamilyclients?: number;
  channel_flag_permanent?: number;
  channel_flag_semi_permanent?: number;
  channel_flag_temporary?: number;
  channel_flag_default?: number;
  channel_needed_talk_power?: number;
}

export interface MoveChannelRequest {
  cpid: number;
  order?: number;
}

// Client actions
export interface KickClientRequest {
  reasonid: 4 | 5; // 4=channel, 5=server
  reasonmsg?: string;
}

export interface BanClientRequest {
  time?: number; // seconds, 0=permanent
  banreason?: string;
}

export interface MoveClientRequest {
  cid: number;
  cpw?: string;
}

export interface PokeClientRequest {
  msg: string;
}

export interface MessageRequest {
  targetmode: 1 | 2 | 3; // 1=client, 2=channel, 3=server
  target?: number;
  msg: string;
}

// Ban
export interface CreateBanRequest {
  ip?: string;
  name?: string;
  uid?: string;
  time?: number;
  banreason?: string;
}

// Token
export interface CreateTokenRequest {
  tokentype: 0 | 1; // 0=server group, 1=channel group tokens)
  tokenid1: number; // group id
  tokenid2: number; // channel id (for channel group tokens)
  tokendescription?: string;
}

// Group operations
export interface CreateGroupRequest {
  name: string;
  type?: number;
}

export interface GroupMemberAction {
  cldbid: number;
}

// Permission operations
export interface SetPermissionRequest {
  permid?: number;
  permsid?: string;
  permvalue: number;
  permnegated?: number;
  permskip?: number;
}

// Generic API response wrapper
export interface ApiResponse<T> {
  data: T;
}

export interface ApiError {
  error: string;
  code?: number;
  details?: string;
}

// Paginated response
export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  offset: number;
  limit: number;
}

// === Server Widget / Banner ===

export type WidgetTheme = 'dark' | 'light' | 'transparent' | 'neon' | 'military' | 'minimal';

/** "simple" = the embed widget; "page" = the complete public server page (#555). */
export type WidgetDisplayMode = 'simple' | 'page';
/** "selected": only the channels in visibleChannels reach any public answer; channels created later stay hidden. */
export type WidgetChannelVisibility = 'all' | 'selected';

/** The fields of a widget its manager sets when creating or editing it. */
export interface WidgetSettings {
  /** Off: every public address of the widget answers like an unknown one; nothing else changes (#582). */
  enabled: boolean;
  theme: WidgetTheme;
  showChannelTree: boolean;
  showClients: boolean;
  hideEmptyChannels: boolean;
  /** Channel banners as the TeamSpeak 6 client shows them (#604). */
  showBanners: boolean;
  /** Pictures stored in these channels are shown as banners even if a guest could not download them; never those of a channel with a password (#637). */
  bannerChannels: number[];
  maxChannelDepth: number;
  displayMode: WidgetDisplayMode;
  /** Readable path /s/<publicPath>, or null. */
  publicPath: string | null;
  channelVisibility: WidgetChannelVisibility;
  visibleChannels: number[];
  /** Address for join links; empty = the connection's host. */
  publicAddress: string;
  /** Page sections (#555 stage 2) in the mini Markdown of utils/mini-markdown. Off or empty = not on the page. */
  aboutEnabled: boolean;
  about: string;
  rulesEnabled: boolean;
  rules: string;
  faqEnabled: boolean;
  faq: WidgetFaqEntry[];
}

/** One FAQ entry of a public page; the list order is the page order. */
export interface WidgetFaqEntry {
  question: string;
  answer: string;
}

export const WIDGET_ABOUT_MAX_LENGTH = 20_000;
export const WIDGET_RULES_MAX_LENGTH = 20_000;
export const WIDGET_FAQ_MAX_ENTRIES = 50;
export const WIDGET_FAQ_QUESTION_MAX_LENGTH = 200;
export const WIDGET_FAQ_ANSWER_MAX_LENGTH = 4_000;

export interface WidgetConfig extends WidgetSettings {
  id: number;
  name: string;
  token: string;
  serverConfigId: number;
  virtualServerId: number;
  serverConfig?: { id: number; name: string; host: string };
  createdAt: string;
  updatedAt: string;
}

export interface CreateWidgetRequest extends Partial<WidgetSettings> {
  name: string;
  serverConfigId: number;
  virtualServerId?: number;
}

export interface UpdateWidgetRequest extends Partial<WidgetSettings> {
  name?: string;
}

/** A channel as the widget manager's visibility picker lists it. */
export interface WidgetChannelOption {
  cid: number;
  pid: number;
  name: string;
  hasPassword: boolean;
}

/** A server group worn by a client on a public page; only groups that have an icon. */
export interface WidgetServerGroup {
  sgid: number;
  name: string;
  iconId: number;
}

/** A readable public path: 3-40 characters a-z, 0-9 and "-", not starting or ending with "-". */
export const WIDGET_PUBLIC_PATH_PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;

export interface WidgetData {
  serverName: string;
  serverHost: string;
  serverPort: number;
  onlineUsers: number;
  maxClients: number;
  uptime: number;
  platform: string;
  version: string;
  theme: WidgetTheme;
  showChannelTree: boolean;
  showClients: boolean;
  channelTree: WidgetChannelNode[];
  fetchedAt: string;
  displayMode: WidgetDisplayMode;
  /** Only with displayMode "page": the groups the clients' `groups` refer to. */
  serverGroups?: WidgetServerGroup[];
  /** Only with displayMode "page", and only when switched on and not empty. */
  about?: string;
  rules?: string;
  faq?: WidgetFaqEntry[];
}

export interface WidgetChannelNode {
  cid: number;
  name: string;
  hasPassword: boolean;
  isspacer: boolean;
  spacerType: 'line' | 'dotline' | 'dashline' | 'center' | 'left' | 'right' | 'repeat' | 'none';
  spacerText: string;
  /** Only when the channel has an icon of its own in the server's icon pool (#671), served at icon/<iconId>; never on a spacer. */
  iconId?: number;
  /** Only when there is a banner to show (#604), served at banner/<cid>. `key` changes with the banner's address, `mode` is TeamSpeak's channel_banner_mode. */
  banner?: { key: string; mode: number };
  clients: WidgetClient[];
  children: WidgetChannelNode[];
}

export interface WidgetClient {
  clid: number;
  nickname: string;
  isAway: boolean;
  isMuted: boolean;
  /** Only with displayMode "page": no input for CHANNEL_TREE_IDLE_MINUTES_DEFAULT minutes (never set while away). */
  isIdle?: boolean;
  /** Only with displayMode "page": IDs of the client's server groups that have an icon (see WidgetData.serverGroups). */
  groups?: number[];
}
