import type { UserPermission } from '@ts6/common';

/** The kinds of the template library with what each needs, as the backend asks for it. */
const NEEDS = {
  serverGroup: ['groups.edit', 'permissions.edit'],
  channelGroup: ['groups.edit', 'permissions.edit'],
  channel: ['channels.edit', 'permissions.edit'],
  musicBot: ['music.manage'],
  flow: ['bots.manage'],
} as const satisfies Record<string, readonly UserPermission[]>;

export const visibleTemplateTabs = (can: (p: UserPermission) => boolean, isAdmin: boolean) => [
  ...(Object.keys(NEEDS) as Array<keyof typeof NEEDS>).filter((kind) => NEEDS[kind].every(can)),
  ...(isAdmin ? ['package' as const] : []),
];
