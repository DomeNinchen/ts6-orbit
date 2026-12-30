import type { UserPermission } from '@ts6/common';

/** The kinds of the template library with what each needs, as the backend asks for it. */
const NEEDS = {
  serverGroup: ['groups.edit', 'permissions.edit'],
  channelGroup: ['groups.edit', 'permissions.edit'],
  channel: ['channels.edit', 'permissions.edit'],
  musicBot: ['music.manage'],
  flow: ['bots.manage'],
} as const satisfies Record<string, readonly UserPermission[]>;

export const TEMPLATE_LABELS = {
  serverGroup: 'nav.items.serverGroups', channelGroup: 'nav.items.channelGroups', channel: 'nav.items.channels', musicBot: 'nav.items.musicBots', flow: 'nav.items.botFlows',
  package: 'pages.templates.packages.title', deploy: 'pages.templates.deploy.title', cleanup: 'pages.templates.cleanup.title',
} as const;

export const visibleTemplateTabs = (can: (p: UserPermission) => boolean, isAdmin: boolean) => [
  ...(Object.keys(NEEDS) as Array<keyof typeof NEEDS>).filter((kind) => NEEDS[kind].every(can)),
  ...(isAdmin ? ['package' as const, 'deploy' as const, 'cleanup' as const] : []),
];
