// One virtual server each on two connections: everything on the first is called "Alpha ...", on the second
// "Bravo ...", so a leftover of the other server shows by its name, whatever part of the page it stands in.
import { test, expect, type Page } from '@playwright/test';
import { SID, testServer } from '../../backend/src/integration/live-server.js';

const servers = [{ name: 'Alpha', ...testServer(1) }, { name: 'Bravo', ...testServer(2) }];
const [alpha, bravo] = servers;
const admin = { username: 'e2e-admin', password: 'Only-for-tests-1' };
const users: Awaited<ReturnType<typeof alpha.connectUser>>[] = [];

const user = async (server: typeof alpha, name: string) => { const u = await server.connectUser(name); users.push(u); return u; };
const cidOf = async (name: string) => Number((await alpha.ts.execute(SID, 'channellist')).find((c: { channel_name: string }) => c.channel_name === name).cid);
const channelOf = async (clid: number) => Number((await alpha.ts.execute(SID, 'clientinfo', { clid }))[0].cid);
const hostMessage = async (server: typeof alpha) => (await server.ts.execute(SID, 'serverinfo'))[0].virtualserver_hostmessage;
const selector = (page: Page) => page.getByRole('banner').getByRole('combobox').first();
const pick = async (page: Page, name: string) => {
  await selector(page).click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(selector(page)).toContainText(name);
};
const signIn = async (page: Page, password = admin.password) => {
  await page.goto('/login');
  await page.locator('#username').fill(admin.username);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'Sign In' }).click();
};
/** All there is to read on the page, with what stands in its fields. */
const shown = (page: Page) => page.evaluate(() => [document.body.innerText, ...[...document.querySelectorAll<HTMLInputElement>('input, textarea')].map((i) => i.value)].join('\n'));

test.beforeAll(async ({ request }) => {
  test.setTimeout(180_000);
  const radios: Promise<unknown>[] = []; // both at once: the search for a new bot's identity takes seconds
  // Runs again after a test that failed; only the first time there is something to set up.
  const first = (await request.post('/api/setup/init', { data: admin })).status() === 201;
  const headers = first ? { Authorization: `Bearer ${(await (await request.post('/api/auth/login', { data: admin })).json()).accessToken}` } : undefined;
  for (const s of servers) {
    if (first) {
      await s.raiseFloodLimits();
      await s.ts.execute(SID, 'serveredit', { virtualserver_name: `${s.name} server`, virtualserver_hostmessage: `${s.name} says hello` });
      for (const place of ['lounge', 'terrace']) await s.ts.execute(SID, 'channelcreate', { channel_name: `${s.name} ${place}`, channel_flag_permanent: 1 });
      await s.ts.execute(SID, 'servergroupadd', { name: `${s.name} crew` });
      await s.ts.execute(SID, 'channelgroupadd', { name: `${s.name} hosts` });
      await s.ts.execute(SID, 'banadd', { ip: '10.9.8.7', time: 3600, banreason: `${s.name} ban` });
      const make = async (path: string, data: object) => {
        const made = await request.post(path, { headers, data, timeout: 120_000 });
        expect(made.status(), await made.text()).toBe(201);
        return made.json();
      };
      const { id: serverConfigId } = await make('/api/servers', { name: s.name, host: '127.0.0.1', webqueryPort: s.webqueryPort, apiKey: s.apiKey });
      await make('/api/bots', { name: `${s.name} flow`, serverConfigId, virtualServerId: SID });
      radios.push(make('/api/music-bots', { name: `${s.name} radio`, serverConfigId, voicePort: s.voicePort }));
    }
    await user(s, `${s.name} guest`);
  }
  await Promise.all(radios);
});
test.afterAll(async () => { for (const u of users) await u.close(); });
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('ts6-privacy-notice', '{"state":{"dismissed":true},"version":0}')); // it lies over buttons
});

test('signing in: a wrong password is refused, the right one opens the pages', async ({ page }) => {
  await page.goto('/clients');
  await expect(page, 'nobody is signed in').toHaveURL(/\/login$/);
  await signIn(page, 'Not-the-password-1');
  await expect(page.getByText('Invalid credentials')).toBeVisible();
  await expect(page).toHaveURL(/\/login$/);
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/clients');
  await expect(page.getByText('Alpha guest'), 'still signed in after a reload').toBeVisible();
});

test('after a server switch nothing of the server before is left on the page', async ({ page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  // The second server gives its list of virtual servers at once and the rest only when told to: before the list
  // is there the pages are empty anyway, what they kept shows between the two.
  let [held, answer] = [Promise.resolve(), () => {}];
  const id = async (name: string) => page.evaluate(async (n) => {
    const token = JSON.parse(localStorage.getItem('ts6-auth')!).state.accessToken;
    return (await (await fetch('/api/servers', { headers: { Authorization: `Bearer ${token}` } })).json()).find((s: { name: string }) => s.name === n).id;
  }, name);
  await page.route(`**/api/servers/${await id('Bravo')}/**`, async (route) => {
    if (!route.request().url().endsWith('/virtual-servers')) await held;
    await route.continue().catch(() => {});
  });
  for (const [path, own] of Object.entries({
    '/dashboard': 'server', '/channels': 'lounge', '/clients': 'guest', '/server-groups': 'crew', '/channel-groups': 'hosts', '/client-database': 'guest', '/permissions': 'crew',
    '/bans': 'ban', '/files': 'lounge', '/bots': 'flow', '/music-bots': 'radio', '/advanced-settings': 'says hello', '/servers': 'server',
  })) {
    await test.step(path, async () => {
      await page.goto(path);
      await expect.poll(() => shown(page), `${path} shows the first server`).toContain(`Alpha ${own}`);
      held = new Promise((resolve) => { answer = resolve; });
      await pick(page, 'Bravo');
      await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('ts6-server')!).state.selectedSid), 'the virtual server is chosen').toBeTruthy();
      expect(await shown(page), `${path} while the second server has not answered`).not.toContain('Alpha');
      answer();
      await expect.poll(() => shown(page), `${path} shows the second server`).toContain(`Bravo ${own}`);
      expect(await shown(page), `${path} with the second server`).not.toContain('Alpha');
      await pick(page, 'Alpha'); // the next page starts with nothing of the second server loaded
    });
  }
});

test('what is ticked on one server is not ticked on the next', async ({ page }) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/server-groups');
  await page.locator('[data-search-target^=sgroup-]', { hasText: 'Alpha crew' }).getByRole('checkbox').click();
  await expect(page.getByRole('button', { name: 'Delete Selected' })).toBeVisible();
  await pick(page, 'Bravo');
  await expect(page.getByText('Bravo crew')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete Selected' })).toHaveCount(0);
});

test('groups and channels are saved to the templates, can be looked at there and deleted', async ({ page }) => {
  const { sgid } = (await alpha.ts.execute(SID, 'servergroupadd', { name: 'Alpha judges' }))[0];
  await alpha.ts.execute(SID, 'servergroupaddperm', { sgid, permsid: 'i_client_talk_power', permvalue: 43, permnegated: 0, permskip: 1 });
  await alpha.ts.execute(SID, 'channelcreate', { channel_name: 'Alpha balcony', channel_topic: 'Upstairs', channel_password: 'x', cpid: await cidOf('Alpha terrace'), channel_flag_permanent: 1 });
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  const save = async () => {
    await page.getByRole('button', { name: 'Save to templates' }).click();
    const dialog = page.getByTestId('save-to-library');
    await expect(dialog.getByLabel('Description')).toHaveValue('From Alpha / Alpha server');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  };

  await page.goto('/server-groups');
  for (const name of ['Alpha judges', 'Admin Server Query']) await page.locator('[data-search-target^=sgroup-]', { hasText: name }).getByRole('checkbox').click();
  await save();
  const result = page.getByTestId('bulk-result');
  await expect(result, 'the one that TeamSpeak keeps out of its snapshot is named').toContainText('Admin Server Query');
  await expect(result).toContainText('groups of query logins');
  await result.getByRole('button', { name: 'Close' }).first().click();
  await page.goto('/channels');
  // The subchannel goes with the one above it: one entry, not two.
  for (const name of ['Alpha terrace', 'Alpha balcony']) await page.locator('[data-search-target^=channel-]', { hasText: name }).last().getByRole('checkbox').first().click();
  await save();
  await expect(page.getByText('Saved to the templates')).toBeVisible();

  await page.goto('/templates');
  const entries = page.getByTestId('library-entry');
  await expect(entries).toHaveCount(1);
  await entries.getByRole('button', { name: 'View' }).click();
  await expect(page.getByTestId('object-view')).toContainText('43 (skip)');
  await page.keyboard.press('Escape');
  await page.getByRole('tab', { name: 'Channels' }).click();
  await expect(entries).toHaveCount(1);
  await entries.getByRole('button', { name: 'View' }).click();
  const balcony = page.getByTestId('object-view').locator('details', { hasText: 'Alpha balcony' }).first();
  await expect(balcony).toContainText('had a password');
  await balcony.locator('summary').first().click();
  await expect(balcony.getByText('Upstairs')).toBeVisible();
  await page.keyboard.press('Escape');
  await entries.getByRole('button', { name: 'Delete' }).click();
  await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Delete' }).click();
  await expect(entries).toHaveCount(0);
});

test('library entries go into a package, which keeps its new order and what was taken out', async ({ page }) => {
  for (const name of ['Alpha captains', 'Alpha keepers', 'Alpha scorers']) await alpha.ts.execute(SID, 'servergroupadd', { name });
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/server-groups');
  for (const name of ['Alpha captains', 'Alpha keepers', 'Alpha scorers']) await page.locator('[data-search-target^=sgroup-]', { hasText: name }).getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Save to templates' }).click();
  await page.getByTestId('save-to-library').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('3 entries saved to the templates')).toBeVisible();

  await page.goto('/server-templates');
  await expect(page, 'the old address leads to the packages').toHaveURL(/\/templates\?tab=package$/);
  await expect(page.getByTestId('new-package')).toBeVisible();
  await page.getByRole('tab', { name: 'Server Groups' }).click();
  await expect(page.getByTestId('add-to-package')).toBeDisabled();
  for (const name of ['Alpha captains', 'Alpha keepers', 'Alpha scorers']) await page.getByRole('checkbox', { name: `Select: ${name}` }).check();
  await page.getByTestId('add-to-package').click();
  const adding = page.getByTestId('add-to-package-dialog');
  await adding.getByLabel('Name').fill('Alpha team');
  await adding.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(page.getByText('Added to the package "Alpha team"')).toBeVisible();

  await page.getByRole('tab', { name: 'Packages' }).click();
  const open = () => page.getByTestId('library-entry').filter({ hasText: 'Alpha team' }).getByRole('button', { name: 'Open' }).click();
  const editor = page.getByTestId('package-editor');
  const objects = editor.getByTestId('package-object');
  await open();
  await expect(objects).toHaveText([/captains/, /keepers/, /scorers/]);
  await editor.getByRole('button', { name: 'Remove: Alpha keepers' }).click();
  await editor.getByRole('button', { name: 'Move down: Alpha captains' }).click();
  await page.getByTestId('package-editor-save').click();
  await expect(editor).toHaveCount(0);
  await page.reload();
  await open();
  await expect(objects).toHaveText([/scorers/, /captains/]);
  await objects.last().locator('summary').first().click();
  await expect(objects.last(), 'TeamSpeak sorts by it').toContainText('i_group_sort_id');
  await editor.getByRole('button', { name: 'Remove: Alpha scorers' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(editor).toHaveCount(0);
  await open();
  await expect(objects, 'without saving nothing changes').toHaveCount(2);
});

test('a group is deployed to another server under a new name and twice, and what is there stays', async ({ page }) => {
  const { sgid } = (await alpha.ts.execute(SID, 'servergroupadd', { name: 'Alpha pilots' }))[0];
  await alpha.ts.execute(SID, 'servergroupaddperm', { sgid, permsid: 'i_client_talk_power', permvalue: 44, permnegated: 0, permskip: 0 });
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/server-groups');
  await page.locator('[data-search-target^=sgroup-]', { hasText: 'Alpha pilots' }).getByRole('checkbox').click();
  await page.getByRole('button', { name: 'Save to templates' }).click();
  await page.getByTestId('save-to-library').getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved to the templates')).toBeVisible();

  await page.goto('/templates?tab=deploy');
  await page.getByTestId('deploy-entries').getByRole('checkbox', { name: /^Alpha pilots/ }).check();
  await page.getByTestId('deploy-compose').click();
  const contents = page.getByTestId('deploy-contents');
  await contents.getByLabel('New name: Alpha pilots').fill('Bravo pilots');
  await contents.getByLabel('Number of: Alpha pilots').fill('2');
  await expect(contents).toContainText('Creates: Bravo pilots, Bravo pilots 2');
  await page.getByTestId('deploy-targets').getByRole('checkbox', { name: 'Bravo server', exact: true }).check();
  await page.getByTestId('deploy-mode').getByRole('radio', { name: /^Add only/ }).check();
  await page.getByTestId('deploy-check').click();
  await expect(page.getByTestId('deploy-check-result')).toContainText('2 server groups are created');
  await page.getByTestId('deploy-run').click();
  await expect(page.getByTestId('deploy-confirm')).toHaveText('Bravo / Bravo server');
  await page.getByRole('dialog').getByRole('button', { name: 'Deploy', exact: true }).click();
  await expect(page.getByTestId('deploy-result')).toContainText('2 created');

  const groups: Array<{ sgid: string; name: string }> = await bravo.ts.execute(SID, 'servergrouplist');
  const names = groups.map((g) => g.name);
  expect(names).toEqual(expect.arrayContaining(['Bravo crew', 'Bravo pilots', 'Bravo pilots 2']));
  expect(names, 'only under the new name').not.toContain('Alpha pilots');
  for (const g of groups.filter((o) => o.name.startsWith('Bravo pilots'))) {
    const perms = await bravo.ts.execute(SID, 'servergrouppermlist', { sgid: g.sgid, '-permsid': '' });
    expect(Number(perms.find((p: { permsid: string }) => p.permsid === 'i_client_talk_power').permvalue), g.name).toBe(44);
  }
});

test('the group of the query logins is never deleted, the one ticked with it is', async ({ page }) => {
  const groups = async () => (await alpha.ts.execute(SID, 'servergrouplist')).map((g: { name: string }) => g.name);
  await alpha.ts.execute(SID, 'servergroupadd', { name: 'Alpha spare' });
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/server-groups');
  const row = (name: string) => page.locator('[data-search-target^="sgroup-"]').filter({ has: page.getByRole('button', { name, exact: true }) });
  await row('Alpha spare').click();
  await expect(page.getByRole('button', { name: 'Delete Group' })).toBeVisible();
  await row('Admin Server Query').click();
  await expect(page.getByRole('button', { name: 'Delete Group' })).toHaveCount(0);
  for (const name of ['Alpha spare', 'Admin Server Query']) await row(name).getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Delete Selected' }).click();
  await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: /^Delete/ }).click();
  await expect(page.getByText('is a group for query logins, so it is not deleted')).toBeVisible();
  await expect.poll(groups).not.toContain('Alpha spare');
  expect(await groups()).toContain('Admin Server Query');
});

test('a saved setting is on the TeamSpeak server, and only on the chosen one', async ({ page }) => {
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/advanced-settings');
  const field = page.getByLabel('Host Message', { exact: true });
  await expect(field).toHaveValue('Alpha says hello');
  await pick(page, 'Bravo'); // not the one the page starts with
  await expect(field).toHaveValue('Bravo says hello');
  await field.fill('Bravo says goodbye');
  await page.locator('div', { has: field }).filter({ has: page.getByRole('button', { name: 'Save' }) }).last().getByRole('button', { name: 'Save' }).first().click();
  await expect.poll(() => hostMessage(bravo)).toBe('Bravo says goodbye');
  await page.reload();
  await expect(field).toHaveValue('Bravo says goodbye');
  expect(await hostMessage(alpha)).toBe('Alpha says hello');
});

test('taking a bulk move back leaves out a client that changed the channel in the meantime', async ({ page }) => {
  const [anna, ben, carla] = [await user(alpha, 'Alpha Anna'), await user(alpha, 'Alpha Ben'), await user(alpha, 'Alpha Carla')];
  const start = await channelOf(anna.clid);
  const [lounge, terrace] = [await cidOf('Alpha lounge'), await cidOf('Alpha terrace')];
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/clients');
  for (const name of ['Anna', 'Ben', 'Carla']) await page.getByRole('row', { name: `Alpha ${name}` }).getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Move', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Alpha lounge' }).click();
  await dialog.getByRole('button', { name: 'Check' }).click();
  await expect(page.getByTestId('bulk-preview')).toContainText('3');
  await dialog.getByRole('button', { name: 'Move', exact: true }).click();
  await expect.poll(async () => Promise.all([anna, ben, carla].map((u) => channelOf(u.clid)))).toEqual([lounge, lounge, lounge]);

  await page.locator('[data-sonner-toast]').getByRole('button', { name: 'Undo' }).click();
  const undo = page.getByTestId('bulk-undo');
  await expect(undo).toContainText('3 of 3 will be done');
  expect((await carla.send('clientmove', { clid: carla.clid, cid: terrace })).id).toBe(0);
  await undo.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId('bulk-result')).toContainText('Changed since then - left as it is');
  expect(await Promise.all([anna, ben, carla].map((u) => channelOf(u.clid)))).toEqual([start, start, terrace]);
});

test('a server is cleaned up only after its name was typed, and only what was listed goes', async ({ page }) => {
  const { sgid } = (await bravo.ts.execute(SID, 'servergroupadd', { name: 'Bravo leftovers' }))[0];
  await bravo.ts.execute(SID, 'channelcreate', { channel_name: 'Bravo stays', channel_flag_permanent: 1 });
  const groups = async (): Promise<string[]> => (await bravo.ts.execute(SID, 'servergrouplist')).filter((g: { type: string }) => g.type === '1').map((g: { name: string }) => g.name);
  await signIn(page);
  await expect(page).toHaveURL(/\/dashboard$/);
  await page.goto('/templates?tab=cleanup');
  await page.getByTestId('cleanup-server').click();
  await page.getByRole('option', { name: 'Bravo server' }).click();
  await page.getByTestId('cleanup-scopes').getByRole('checkbox', { name: 'All server groups' }).check();
  await page.getByTestId('cleanup-check').click();
  const list = page.getByTestId('cleanup-list');
  await expect(list).toContainText('Bravo leftovers');
  await expect(list).not.toContainText('Bravo stays');
  await expect(list, 'files are only lost with channels').not.toContainText('files');

  await page.getByTestId('cleanup-run').click();
  const dialog = page.getByRole('dialog');
  const go = dialog.getByRole('button', { name: 'Clean up', exact: true });
  await expect(go).toBeDisabled();
  await dialog.getByTestId('cleanup-name').fill('Alpha server');
  await expect(go).toBeDisabled();
  expect(await groups()).toContain('Bravo leftovers');
  await dialog.getByTestId('cleanup-name').fill('Bravo server');
  await go.click();
  await expect(page.getByTestId('cleanup-result')).toContainText('Bravo leftovers');
  await expect(page.getByTestId('cleanup-result'), 'the focus goes to the result').toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: 'Clean-up ended' })).toBeVisible();

  const [info] = await bravo.ts.execute(SID, 'serverinfo');
  const left = await bravo.ts.execute(SID, 'servergrouplist');
  expect(left.filter((g: { type: string }) => g.type === '1').map((g: { sgid: string }) => g.sgid), 'the default group stays').toEqual([info.virtualserver_default_server_group]);
  expect(left.map((g: { sgid: string }) => g.sgid)).not.toContain(sgid);
  expect((await bravo.ts.execute(SID, 'channellist')).map((c: { channel_name: string }) => c.channel_name)).toContain('Bravo stays');

  // The way back leads to the server that was cleaned up, not to the one in the selector, and has its backup chosen.
  await expect(selector(page)).toContainText('Alpha');
  await page.getByTestId('cleanup-result').getByRole('link', { name: 'Snapshot comparison' }).click();
  await expect(selector(page)).toContainText('Bravo');
  await page.getByTestId('snapshot-compare-run').click();
  await expect(page.getByTestId('snapshot-compare-result')).toContainText('Bravo leftovers');
});
