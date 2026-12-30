// A server template (#707): groups, channels, permissions, flows and, when wanted, settings of a virtual
// server as a file without clients, secrets and ids, to set up empty virtual servers with.
import type { CleanupScope } from './server-cleanup.js';
import type { FlowTemplateFile, FlowTemplateTarget } from './flow-template.js';
import type { SnapshotObjectKind } from './snapshot-compare.js';
import type { SnapshotMigrateChannelChoice, SnapshotMigrateCheck } from './snapshot-migrate.js';
import type { SnapshotResetOutcome, SnapshotRestoreResult } from './snapshot-restore.js';

export const SERVER_TEMPLATE_FORMAT = 'ts6-server-template';
export const SERVER_TEMPLATE_FORMAT_VERSION = 1;
/**
 * The first number the file gives a group or channel in place of its id. Far above any real id, so that a
 * number in a flow is either the one or the other.
 */
export const SERVER_TEMPLATE_FIRST_REF = 1_000_001;

/** A plain number, or with the two flags a server group's permission can have. */
export type ServerTemplatePerms = Record<string, number | { value: number; negated?: true; skip?: true }>;

export interface ServerTemplateGroup { ref: number; name: string; perms: ServerTemplatePerms }

export interface ServerTemplateChannel {
  ref: number;
  /** The ref of the channel above; 0 = top level. It stands before its subchannels, and siblings stand in their order. */
  parent: number;
  /** TeamSpeak's own field names; an empty one is left out. */
  fields: Record<string, string>;
  perms: ServerTemplatePerms;
  /** It had a password, which is not in the file: whoever applies the template gives it a new one or none. */
  password?: true;
  default?: true;
}

export interface ServerTemplateFile {
  format: typeof SERVER_TEMPLATE_FORMAT;
  formatVersion: number;
  name: string;
  serverGroups: ServerTemplateGroup[];
  channelGroups: ServerTemplateGroup[];
  channels: ServerTemplateChannel[];
  server?: {
    /** virtualserver_ fields. */
    settings: Record<string, string>;
    /** Refs of the default groups. */
    defaultServerGroup?: number;
    defaultChannelGroup?: number;
    defaultChannelAdminGroup?: number;
  };
  /** Their object inputs name groups and channels by ref in `default`; one from the library may only have `names`. */
  flows?: FlowTemplateFile[];
  /** Since #714; managers from before leave them out. */
  musicBots?: Array<{ name: string } & MusicBotTemplate>;
}

/** A saved music bot (#556): never its identity, passwords, default channel, playlists or exempt groups. */
export interface MusicBotTemplate {
  settings: Record<string, unknown>;
  /** The autoplay station; the target takes its own one with this address or adds it. */
  station: { name: string; url: string; genre: string | null; imageUrl: string | null } | null;
  avatar: { mimeType: string; base64: string } | null;
}

/** What is in a package and in which order; a list that is missing stays as it is, and what a list does not name is taken out. */
export interface PackageLayout {
  /** Refs. An order other than the one before is kept in the permission i_group_sort_id, which TeamSpeak sorts groups by. */
  serverGroups?: number[];
  channelGroups?: number[];
  /** In any order, except that the channels with the same parent stand in theirs. */
  channels?: Array<{ ref: number; parent: number }>;
  /** Places in the file's lists, from 0. */
  flows?: number[];
  musicBots?: number[];
  /** Whether the server settings stay. */
  server?: boolean;
  /** By ref: another name, and how many of it there are to be ("Name", "Name 2", "Name 3"; a channel with everything below it). */
  changes?: Partial<Record<'serverGroups' | 'channelGroups' | 'channels', Record<number, { name?: string; count?: number }>>>;
}
export const PACKAGE_COUNT_MAX = 50;

/** What a deploy or a package is put together from: a package, entries of the library, and music bots as the create form sends them. */
export interface PackageSource {
  packageId?: number;
  entryIds?: number[];
  /** Name, settings and radio station count; identity, passwords and default channel belong to one server. */
  newMusicBots?: Array<Record<string, unknown>>;
}

/** POST /user-templates/packages/compose: the file as it is now, for the preview; nothing is saved. */
export interface PackageComposition {
  file: ServerTemplateFile;
  /** Goes with the layout and the deploy, which are refused when the file has changed since. */
  hash: string;
}

/** POST /user-templates/packages and PUT …/packages/:id. A package is a copy: later changes of the library do not reach it. */
export interface PackageSaveRequest extends Omit<PackageSource, 'packageId'> {
  name?: string;
  description?: string;
  /** Entries of the library to put in. One of the same kind and name in the package is replaced where it stands. */
  entryIds?: number[];
  /** POST: a server template file to start with. */
  file?: unknown;
  /** PUT: applied before `entryIds`, to the package as it was at `version`. POST: applied to what was put together, as `hash` names it. */
  layout?: PackageLayout;
  version?: string;
  hash?: string;
}

export interface PackageSaveResult {
  id: number;
  name: string;
  version: string;
  /** What became of `entryIds`; skipped: another one of this kind and name came before it in the same request. */
  entries: Array<{ id: number; kind: SnapshotObjectKind | 'flow' | 'musicBot'; name: string; status: 'added' | 'replaced' | 'skipped' }>;
}

/** The template library (#714): a server group, a channel group or a channel with its subchannels, as a server template file with just that. */
export const LIBRARY_PATHS = { serverGroup: 'server-groups', channelGroup: 'channel-groups', channel: 'channels' } as const satisfies Record<SnapshotObjectKind, string>;

/** POST /user-templates/server-groups, …/channel-groups and …/channels: one entry for each id. Answers a BulkResult. */
export interface LibrarySaveRequest {
  serverConfigId: number;
  virtualServerId: number;
  ids: number[];
  description?: string;
  /** Puts it in place of the caller's newest entry of the same name (an admin: of anybody's), where there is one. */
  replace?: boolean;
}

/** GET …/template: the file, and what of the server is not in it. */
export interface ServerTemplateExport {
  template: ServerTemplateFile;
  leftOut: {
    members: number;
    channelMembers: number;
    clientPermissions: number;
    /** Channels whose password is not in the file. */
    passwords: number;
    /** Different pictures of groups and channels; TeamSpeak's own icons are kept. */
    icons: number;
    /** Banner and button addresses that lead to a file on this server. */
    banners: number;
    /** Links in texts to a client, a channel or a file of this server. */
    links: number;
    /** Flows that cannot be a template, with the reason. */
    flows: Array<{ name: string; reason: string }>;
  };
}

/**
 * full: a group or channel of the same name is set to what the template says. add: it stays as it is, and so do the order
 * and the default channel. Neither deletes anything, and a flow or music bot of the same name always stays.
 */
export type ServerTemplateMode = 'full' | 'add';

/** POST …/template/apply. */
export interface ServerTemplateApplyRequest extends PackageSource {
  /** The composition's, with the layout made for it. */
  hash?: string;
  layout?: PackageLayout;
  /** Left out: full. */
  mode?: ServerTemplateMode;
  /** Also the server settings in the file. Off unless asked for. */
  server?: boolean;
  flows?: boolean;
  musicBots?: boolean;
  /** For each channel in the result's `passwords` one, or `noPassword`; `id` is its ref. */
  channels?: SnapshotMigrateChannelChoice[];
  /** Preview only: nothing is changed and no backup is taken. */
  dryRun?: boolean;
  /** Preview only: as if this clean-up (POST …/cleanup) had been carried out before. */
  afterCleanup?: CleanupScope[];
  skipBackup?: boolean;
}

/** One permission or setting of something that is there already, set to what the template says. */
export interface ServerTemplateChange extends Omit<SnapshotResetOutcome, 'kind'> {
  kind: SnapshotObjectKind | 'server';
}

export interface ServerTemplateFlowOutcome {
  name: string;
  /** skipped: a flow of this name is on the virtual server. */
  status: 'ready' | 'created' | 'skipped' | 'failed';
  id?: number;
  message?: string;
  /** What to fill in or look at before switching it on; `node` is the node's label. */
  open: FlowTemplateTarget[];
}

/** skipped: the virtual server has a music bot of this name. */
export type ServerTemplateMusicBotOutcome = Omit<ServerTemplateFlowOutcome, 'open'>;

export interface ServerTemplateApplyResult extends Omit<SnapshotRestoreResult, 'resets'> {
  changes: ServerTemplateChange[];
  flows: ServerTemplateFlowOutcome[];
  musicBots: ServerTemplateMusicBotOutcome[];
  /** Refs of the channels that need a password, or the decision to have none: the file only says that there was one. */
  passwords: number[];
  /** In a preview. */
  check?: Omit<SnapshotMigrateCheck, 'leftOut'>;
  /** Why it ended early; what is listed was done. */
  stopped?: string;
}
