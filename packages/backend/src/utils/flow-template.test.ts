import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addedCapabilities, checkFlowTemplate, compareSemver, flowCapabilities, flowDiff, flowTemplateUpdate, flowToTemplate, flowUrlHost, parseFlowTemplate, templateIdFromName, templateNodes, templateToFlowData,
  FLOW_TEMPLATE_FORMAT_VERSION, FLOW_TEMPLATE_MAX_BYTES, FLOW_TEMPLATE_MAX_NODES,
} from '@ts6/common';

const TOKEN = 'Bearer sk-live-9f8e7d6c5b4a';
const URL_TOKEN = 'q8Zr7Wm2';
const URL_PW = 'hunter2pw';
const BODY_KEY = 'body-api-key-55aa';
const HOOK_SECRET = 'whsec-0123456789';
const CHANNEL_PW = 'chanpw-Secret!';
const QUERY_PW = 'loginpw-77';

function sampleFlow() {
  return {
    template: { id: 'support-system', config: { supportChannelId: '5' } },
    nodes: [
      { id: 'n1', type: 'trigger_webhook', label: 'Hook', config: { path: 'hook', secret: HOOK_SECRET }, x: 0, y: 0 },
      { id: 'n2', type: 'action_move', label: 'Move', config: { channelId: '5' }, x: 200, y: 0 },
      { id: 'n3', type: 'action_channelEdit', label: 'Rename', config: { channelId: '5', channel_name: 'Support', channel_password: CHANNEL_PW }, x: 400, y: 0 },
      { id: 'n4', type: 'action_countOnlineInGroups', label: 'Count', config: { groupIds: '7, 8', excludeChannelIds: '{{temp.afk}}', storeAs: 'n' }, x: 600, y: 0 },
      { id: 'n5', type: 'action_httpRequest', label: 'Call', config: {
        url: `https://user:${URL_PW}@api.example.com/x?token=${URL_TOKEN}&page=2&{{event.clid}}`,
        method: 'POST', headers: { Authorization: TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: BODY_KEY, text: 'hello {{event.client_nickname}}' }),
      }, x: 800, y: 0 },
      { id: 'n6', type: 'action_webquery', label: 'Set owner', config: { command: 'setclientchannelgroup', params: { cgid: '9', cid: '{{temp.lastCreatedChannelId}}', cldbid: '12' } }, x: 1000, y: 0 },
      { id: 'n7', type: 'condition', label: 'Team?', config: { expression: 'hasGroup(7)' }, x: 1200, y: 0 },
      { id: 'n8', type: 'action_webquery', label: 'Login', config: { command: 'clientsetserverquerylogin', params: { client_login_name: 'x', client_login_password: QUERY_PW } }, x: 1400, y: 0 },
      { id: 'n9', type: 'action_voicePlay', label: 'Play', config: { botId: '3', songId: '44' }, x: 1600, y: 0 },
    ],
    edges: [
      { id: 'e1', source: 'n1', sourcePort: 'out', target: 'n2', targetPort: 'in', waypoints: [{ x: 100, y: 50 }] },
      { id: 'e2', source: 'n2', sourcePort: 'out', target: 'n3', targetPort: 'in' },
    ],
  };
}

test('positive control: the sample really carries every secret before export', () => {
  const raw = JSON.stringify(sampleFlow());
  for (const s of [TOKEN, URL_TOKEN, URL_PW, BODY_KEY, HOOK_SECRET, CHANNEL_PW, QUERY_PW]) assert.ok(raw.includes(s), s);
});

test('export removes every secret and lists where', () => {
  const { template } = flowToTemplate(sampleFlow(), { name: 'Support Desk' });
  const text = JSON.stringify(template);
  for (const s of [TOKEN, URL_TOKEN, URL_PW, BODY_KEY, HOOK_SECRET, CHANNEL_PW, QUERY_PW]) assert.ok(!text.includes(s), `leaked ${s}`);
  // Harmless parts stay: header name, other query params, placeholders, body text.
  const n5 = template.flow.nodes.find((n) => n.id === 'n5')!;
  assert.equal(n5.config.url, 'https://api.example.com/x?token=&page=2&{{event.clid}}');
  assert.deepEqual(n5.config.headers, { Authorization: '', 'Content-Type': 'application/json' });
  assert.equal(JSON.parse(n5.config.body as string).text, 'hello {{event.client_nickname}}');
  const fields = template.secrets.map((s) => `${s.node}:${s.field}`).sort();
  assert.deepEqual(fields, ['n1:secret', 'n3:channel_password', 'n5:body', 'n5:headers.Authorization','n5:url', 'n8:params.client_login_password']);
});

test('export empties tokens in webhook and bot addresses and API-key style parameters', () => {
  const PATH_TOKEN = 'pathTok-Zx81_q';
  const node = (id: string, config: Record<string, unknown>) => ({ id, type: 'action_httpRequest', label: id, config, x: 0, y: 0 });
  const flow = { nodes: [
    node('d', { url: `https://discord.com/api/webhooks/1234567890/${PATH_TOKEN}?wait=true` }),
    node('s', { url: `https://hooks.slack.com/services/T0001/B0002/${PATH_TOKEN}` }),
    node('t', { url: `https://api.telegram.org/bot123456:${PATH_TOKEN}/sendMessage?chat_id=5` }),
    node('k', { url: `https://maps.example/geo?key=${PATH_TOKEN}&access_key=${PATH_TOKEN}&q=x`, body: JSON.stringify({ auth: PATH_TOKEN, key: PATH_TOKEN, text: 'hi' }) }),
    node('r', { url: 'https://example.com/api/v1/users/42', body: 'page=1' }),
  ], edges: [] };
  assert.ok(JSON.stringify(flow).includes(PATH_TOKEN), 'positive control');
  const { template } = flowToTemplate(flow, { name: 'Hooks' });
  assert.ok(!JSON.stringify(template).includes(PATH_TOKEN), 'a path or parameter token leaked');
  const url = (id: string) => template.flow.nodes.find((n) => n.id === id)!.config.url;
  assert.equal(url('d'), 'https://discord.com/api/webhooks/1234567890/?wait=true');
  assert.equal(url('s'), 'https://hooks.slack.com/services/T0001/B0002/');
  assert.equal(url('t'), 'https://api.telegram.org/bot/sendMessage?chat_id=5');
  assert.equal(url('k'), 'https://maps.example/geo?key=&access_key=&q=x');
  assert.equal(url('r'), 'https://example.com/api/v1/users/42', 'an ordinary address stays');
  assert.equal(JSON.parse(template.flow.nodes.find((n) => n.id === 'k')!.config.body as string).text, 'hi');
  assert.deepEqual(template.secrets.map((s) => `${s.node}:${s.field}`).sort(), ['d:url', 'k:body', 'k:url', 's:url', 't:url']);
});

test('export empties the headers the editor keeps as typed text, too', () => {
  const RAW = 'rawHeaderTok-41x';
  const node = (id: string, headersRaw: string) => ({ id, type: 'action_httpRequest', label: id, config: { url: 'https://a.example/', headers: { Authorization: `Bearer ${RAW}` }, headersRaw }, x: 0, y: 0 });
  const flow = { nodes: [
    node('j', JSON.stringify({ Authorization: `Bearer ${RAW}`, 'Content-Type': 'application/json' })),
    node('h', `{"Authorization":"Bearer ${RAW}`),
    node('c', '{"Content-Type":"application/json"}'),
  ], edges: [] };
  assert.ok(JSON.stringify(flow).includes(RAW), 'positive control');
  const { template } = flowToTemplate(flow, { name: 'Raw' });
  assert.ok(!JSON.stringify(template).includes(RAW), 'the typed header text leaked');
  const raw = (id: string) => template.flow.nodes.find((n) => n.id === id)!.config.headersRaw;
  assert.deepEqual(JSON.parse(raw('j') as string), { Authorization: '', 'Content-Type': 'application/json' });
  assert.equal(raw('h'), '', 'half-typed text is dropped whole');
  assert.equal(raw('c'), '{"Content-Type":"application/json"}', 'harmless headers stay');
  assert.deepEqual(template.secrets.map((s) => `${s.node}:${s.field}`).sort(), ['h:headers.Authorization', 'h:headersRaw', 'j:headers.Authorization', 'j:headersRaw', 'c:headers.Authorization'].sort());
});

test('export turns server ids into inputs, one per object, and warns about the rest', () => {
  const { template, warnings } = flowToTemplate(sampleFlow(), { name: 'Support Desk' });
  assert.equal(template.id, 'support-desk');
  assert.equal(template.version, '1.0.0');
  assert.equal((template as any).template, undefined);
  const byKey = Object.fromEntries(template.inputs.map((i) => [i.key, i]));
  assert.deepEqual(byKey.channel1.targets, [{ node: 'n2', field: 'channelId' }, { node: 'n3', field: 'channelId' }]);
  assert.equal(byKey.channel1.default, '5');
  assert.equal(byKey.servergroup1.default, '7,8');
  assert.equal(byKey.servergroup1.multiple, true);
  assert.deepEqual(byKey.channelgroup1.targets, [{ node: 'n6', field: 'params.cgid' }]);
  assert.deepEqual(byKey.bot1.targets, [{ node: 'n9', field: 'botId' }]);
  assert.equal(template.inputs.length, 4, 'placeholders like {{temp.afk}} are not inputs');
  assert.deepEqual(warnings.map((w) => `${w.node}:${w.field}:${w.reason}`).sort(), ['n6:params.cldbid:webquery', 'n7:expression:expression']);
});

test('round trip: export -> file text -> check -> import gives the original flow (minus secrets)', () => {
  const original = sampleFlow();
  const { template } = flowToTemplate(original, { name: 'Support Desk', author: 'someone' });
  const check = parseFlowTemplate(JSON.stringify(template, null, 2));
  assert.ok(check.ok, check.ok ? '' : check.errors.join('\n'));
  // The import dialog sends a value for every input; mapped onto the same objects here.
  const same = Object.fromEntries(check.template.inputs.map((i) => [i.key, i.default ?? '']));
  const { flowData, missing, invalid } = templateToFlowData(check.template, same);
  assert.deepEqual(missing, []);
  assert.deepEqual(invalid, []);
  assert.deepEqual(flowData.imported, { id: 'support-desk', version: '1.0.0', name: 'Support Desk' });
  assert.deepEqual(flowData.edges, original.edges);
  const strip = (n: any) => ({ ...n, config: { ...n.config } });
  const n2 = flowData.nodes.find((n) => n.id === 'n2')!;
  assert.deepEqual(strip(n2), strip(original.nodes[1]));
  assert.equal(flowData.nodes.find((n) => n.id === 'n4')!.config.groupIds, '7,8');
});

test('import maps input values onto every target; empty required input is reported', () => {
  const { template } = flowToTemplate(sampleFlow(), { name: 'X' });
  const { flowData, missing, invalid } = templateToFlowData(template, { channel1: '42', servergroup1: '11,12', channelgroup1: '3', bot1: '1' });
  assert.deepEqual([missing, invalid], [[], []]);
  assert.equal(flowData.nodes.find((n) => n.id === 'n2')!.config.channelId, '42');
  assert.equal(flowData.nodes.find((n) => n.id === 'n3')!.config.channelId, '42');
  assert.equal(flowData.nodes.find((n) => n.id === 'n4')!.config.groupIds, '11,12');
  assert.equal((flowData.nodes.find((n) => n.id === 'n6')!.config.params as any).cgid, '3');
  assert.deepEqual(templateToFlowData(template, { channel1: '42', channelgroup1: '3', bot1: '  ' }).missing, ['bot1']);
});

test('import never falls back to the ids of the exporting server; lists may stay empty; ids are checked', () => {
  const { template } = flowToTemplate(sampleFlow(), { name: 'X' });
  // Positive control: the file does carry the old ids.
  assert.equal(template.inputs.find((i) => i.key === 'channel1')!.default, '5');
  const { flowData, missing } = templateToFlowData(template, {});
  assert.deepEqual(missing, ['channel1', 'channelgroup1', 'bot1'], 'a list input (servergroup1) is optional');
  assert.equal(flowData.nodes.find((n) => n.id === 'n2')!.config.channelId, '');
  assert.equal(flowData.nodes.find((n) => n.id === 'n4')!.config.groupIds, '');
  const ok = { channel1: '42', channelgroup1: '3', bot1: '1' };
  assert.deepEqual(templateToFlowData(template, { ...ok, channel1: 'abc' }).invalid, ['channel1']);
  assert.deepEqual(templateToFlowData(template, { ...ok, channel1: '1,2' }).invalid, ['channel1'], 'one channel, not a list');
  assert.deepEqual(templateToFlowData(template, { ...ok, servergroup1: '1, 2' }).invalid, []);
  // A text input still uses its default.
  const withText = validTemplate();
  withText.inputs.push({ key: 'greeting', type: 'text', label: 'Greeting', default: 'hi', targets: [{ node: 'n3', field: 'channel_name' }] });
  assert.equal(templateToFlowData(withText, ok).flowData.nodes.find((n) => n.id === 'n3')!.config.channel_name, 'hi');
});

test('capabilities: what the flow can do, with hosts and changing ServerQuery commands', () => {
  const { template } = flowToTemplate(sampleFlow(), { name: 'X' });
  const caps = Object.fromEntries(flowCapabilities(template.flow.nodes).map((c) => [c.kind, c]));
  assert.deepEqual(Object.keys(caps).sort(), ['channels', 'http', 'move', 'serverquery', 'voice', 'webhookTrigger']);
  assert.deepEqual(caps.http.details, ['api.example.com'], 'no credentials in the host');
  assert.deepEqual(caps.serverquery.details, ['setclientchannelgroup', 'clientsetserverquerylogin']);
  assert.deepEqual(caps.channels.nodes, ['n3']);
  // A malicious file: internal address + kick. Reading commands are not listed, placeholder commands are.
  const evil = [
    { id: 'a', type: 'action_httpRequest', config: { url: 'http://127.0.0.1:3001/api/settings' }, x: 0, y: 0 },
    { id: 'b', type: 'action_kick', config: { reasonmsg: 'bye' }, x: 0, y: 0 },
    { id: 'c', type: 'action_webquery', config: { command: 'serverinfo' }, x: 0, y: 0 },
    { id: 'd', type: 'action_webquery', config: { command: '{{event.msg}}' }, x: 0, y: 0 },
  ];
  const ev = Object.fromEntries(flowCapabilities(evil).map((c) => [c.kind, c]));
  assert.deepEqual(ev.http.details, ['127.0.0.1:3001']);
  assert.deepEqual(ev.kick.nodes, ['b']);
  assert.deepEqual(ev.serverquery.nodes, ['d']);
  assert.equal(flowUrlHost('https://u:p@h.example:8080/x?y=1'), 'h.example:8080');
  assert.equal(flowUrlHost('{{var.url}}'), '{{var.url}}');
});

function validTemplate(): any {
  return JSON.parse(JSON.stringify(flowToTemplate(sampleFlow(), { name: 'X' }).template));
}

test('check: refuses broken, too new, too large and unknown things with readable errors', () => {
  const errs = (t: unknown) => { const r = checkFlowTemplate(t); assert.equal(r.ok, false); return (r as any).errors.join('\n'); };
  assert.ok(checkFlowTemplate(validTemplate()).ok);
  assert.match(errs({ hello: 1 }), /not a flow template/);
  assert.match(errs({ ...validTemplate(), formatVersion: FLOW_TEMPLATE_FORMAT_VERSION + 1 }), /Update the manager/);
  const noName = validTemplate(); delete noName.name; delete noName.version;
  assert.match(errs(noName), /"name"/); assert.match(errs(noName), /"version"/);
  const badType = validTemplate(); badType.flow.nodes[0].type = 'action_rmRf';
  assert.match(errs(badType), /unknown node type "action_rmRf"/);
  const badEdge = validTemplate(); badEdge.flow.edges[0].target = 'nope';
  assert.match(errs(badEdge), /node that does not exist/);
  const badTarget = validTemplate(); badTarget.inputs[0].targets = [{ node: 'n2', field: '__proto__.polluted' }];
  assert.match(errs(badTarget), /"targets"/);
  const badNames = validTemplate(); badNames.inputs[0].names = [1];
  assert.match(errs(badNames), /"names"/);
  const dup = validTemplate(); dup.flow.nodes[1].id = 'n1';
  assert.match(errs(dup), /used twice/);
  const many = validTemplate(); many.flow.nodes = Array.from({ length: FLOW_TEMPLATE_MAX_NODES + 1 }, (_, i) => ({ id: `x${i}`, type: 'log', config: {}, x: 0, y: 0 }));
  assert.match(errs(many), /at most 500/);
  const big = parseFlowTemplate(JSON.stringify({ ...validTemplate(), description: 'x'.repeat(FLOW_TEMPLATE_MAX_BYTES) }));
  assert.equal(big.ok, false);
  assert.match((big as any).errors[0], /larger than 1 MB/);
  assert.match((parseFlowTemplate('{nope') as any).errors[0], /not valid JSON/);
});

test('check: translations in every UI language are taken, an unknown language is refused', () => {
  const withLang = (lang: string) => checkFlowTemplate({ ...validTemplate(), translations: { [lang]: { name: 'Служба поддержки' } } });
  for (const lang of ['de', 'en', 'fr', 'pl', 'pt', 'ru', 'zh']) assert.ok(withLang(lang).ok, lang);
  const unknown = withLang('xx');
  assert.equal(unknown.ok, false);
  assert.match((unknown as any).errors.join('\n'), /"translations\.xx": only de, en, fr, pl, pt, ru and zh/);
});

test('semver comparison is numeric, not text', () => {
  assert.equal(compareSemver('1.10.0', '1.9.0'), 1);
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
  assert.equal(compareSemver('0.9.9', '1.0.0'), -1);
});

test('diff: added, removed and changed nodes, edges by endpoints, positions ignored, secrets never shown', () => {
  const before = sampleFlow();
  const after = sampleFlow();
  after.nodes = after.nodes.filter((n) => n.id !== 'n7');
  after.nodes.push({ id: 'n10', type: 'action_kick', label: 'Kick', config: { reasonmsg: 'bye' }, x: 0, y: 0 } as any);
  const call = after.nodes.find((n) => n.id === 'n5')!;
  call.x = 9999;
  (call.config as any).headers = { Authorization: 'Bearer other', 'Content-Type': 'application/json' };
  (call.config as any).url = 'https://evil.example.net/x';
  after.edges = [after.edges[0], { id: 'e9', source: 'n2', sourcePort: 'out', target: 'n10', targetPort: 'in' }];
  after.edges[0].id = 'renamed';

  const d = flowDiff(before, after);
  assert.deepEqual(d.added.map((n) => n.id), ['n10']);
  assert.deepEqual(d.removed.map((n) => n.id), ['n7']);
  assert.deepEqual(d.changed.map((n) => n.id), ['n5']);
  const fields = Object.fromEntries(d.changed[0].fields.map((f) => [f.field, f]));
  assert.deepEqual(Object.keys(fields), ['url'], 'the changed token is a secret: emptied on both sides, not shown');
  assert.equal(fields.url.after, 'https://evil.example.net/x');
  assert.ok(!JSON.stringify(d).includes(TOKEN) && !JSON.stringify(d).includes('Bearer other') && !JSON.stringify(d).includes(URL_TOKEN), 'secret values never shown');
  assert.equal(d.edgesAdded, 1);
  assert.equal(d.edgesRemoved, 1, 'e1 kept despite the new id, e2 removed');
  // Positive control: identical flows give an empty diff.
  assert.deepEqual(flowDiff(sampleFlow(), sampleFlow()), { added: [], removed: [], changed: [], edgesAdded: 0, edgesRemoved: 0 });
});

test('update: values come from the installed flow, local edits and new capabilities show, major means map again', () => {
  const v1 = flowToTemplate(sampleFlow(), { id: 'sup', name: 'Support', version: '1.0.0' }).template;
  // Installed on another server: channel 5 became 50, groups 7,8 became 70, the admin renamed a label.
  const values = Object.fromEntries(v1.inputs.map((i) => [i.key, i.type === 'channel' ? '50' : i.type === 'servergroup' ? '70' : i.type === 'channelgroup' ? '90' : i.type === 'bot' ? '30' : i.default ?? '']));
  const installed = templateToFlowData(v1, values).flowData;
  installed.nodes.find((n) => n.id === 'n2')!.label = 'Move here';

  const v11 = JSON.parse(JSON.stringify(v1));
  v11.version = '1.1.0';
  v11.flow.nodes.push({ id: 'n10', type: 'action_ban', label: 'Ban', config: {}, x: 0, y: 0 });
  v11.flow.nodes.find((n: any) => n.id === 'n5').config.url = 'https://other.example.org/y';

  const u = flowTemplateUpdate(v11, { id: 4, name: 'Mine', enabled: true, flowData: installed }, v1);
  assert.equal(u.relation, 'newer');
  assert.equal(u.major, false);
  assert.deepEqual(u.values, values, 'mapping taken over from the installed flow');
  assert.deepEqual(u.againstPrevious!.added.map((n) => n.id), ['n10']);
  assert.ok(!u.againstPrevious!.changed.some((c) => c.id === 'n2'), 'author changed nothing in n2');
  // Local: the label edit would be lost, mapped ids are not a change, the emptied secrets are not either.
  const local = Object.fromEntries(u.againstLocal.changed.map((c) => [c.id, c.fields.map((f) => f.field)]));
  assert.deepEqual(local.n2, ['label']);
  assert.ok(!('n4' in local), 'mapped group ids equal');
  assert.ok(!local.n1, 'emptied webhook secret not shown as a change');
  assert.deepEqual(u.newCapabilities.map((c) => [c.kind, c.details]), [['http', ['other.example.org']], ['ban', undefined]]);

  const v2 = { ...v11, version: '2.0.0' };
  const major = flowTemplateUpdate(v2, { id: 4, name: 'Mine', enabled: true, flowData: installed }, null);
  assert.equal(major.major, true);
  assert.deepEqual(major.values, {});
  assert.equal(major.againstPrevious, null);
  assert.equal(flowTemplateUpdate({ ...v1, version: '0.9.0' }, { id: 4, name: 'Mine', enabled: true, flowData: installed }, null).relation, 'older');
  assert.deepEqual(addedCapabilities(flowCapabilities(v1.flow.nodes), flowCapabilities(v1.flow.nodes)), []);
});

test('recording trigger exports and imports; its exclusion lists become inputs', () => {
  const flow = {
    nodes: [
      { id: 'n1', type: 'trigger_recording', label: 'Recording Started', config: { recordingEvent: 'started', excludeServerGroups: '6, 9', excludeChannels: '12' }, x: 0, y: 0 },
      { id: 'n2', type: 'action_kick', label: 'Kick', config: { reason: 'No recording' }, x: 200, y: 0 },
    ],
    edges: [{ id: 'e1', source: 'n1', sourcePort: 'out', target: 'n2', targetPort: 'in' }],
  };
  const { template } = flowToTemplate(flow, { name: 'Recording Guard' });
  const check = parseFlowTemplate(JSON.stringify(template));
  assert.ok(check.ok, check.ok ? '' : check.errors.join('\n'));
  const byKey = Object.fromEntries(check.template.inputs.map((i) => [i.key, i]));
  assert.deepEqual(byKey.servergroup1.targets, [{ node: 'n1', field: 'excludeServerGroups' }]);
  assert.deepEqual(byKey.channel1.targets, [{ node: 'n1', field: 'excludeChannels' }]);
  const { flowData, missing, invalid } = templateToFlowData(check.template, { servergroup1: '20', channel1: '30' });
  assert.deepEqual([missing, invalid], [[], []]);
  assert.deepEqual(flowData.nodes[0].config, { recordingEvent: 'started', excludeServerGroups: '20', excludeChannels: '30' });
});

test('switch node exports and imports with its cases and case edges; a case with an id is warned about', () => {
  const flow = {
    nodes: [
      { id: 'n1', type: 'trigger_event', label: 'Join', config: { eventName: 'notifycliententerview' }, x: 0, y: 0 },
      { id: 'n2', type: 'switch', label: 'Who?', config: { cases: ['hasGroup(7)', "event.client_nickname == 'x'"] }, x: 200, y: 0 },
      { id: 'n3', type: 'action_kick', label: 'Kick', config: {}, x: 400, y: 0 },
    ],
    edges: [
      { id: 'e1', source: 'n1', sourcePort: 'out', target: 'n2', targetPort: 'in' },
      { id: 'e2', source: 'n2', sourcePort: 'case_2', target: 'n3', targetPort: 'in' },
      { id: 'e3', source: 'n2', sourcePort: 'else', target: 'n3', targetPort: 'in' },
    ],
  };
  const { template, warnings } = flowToTemplate(flow, { name: 'Switch' });
  assert.deepEqual(warnings.map((w) => `${w.node}:${w.field}:${w.reason}`), ['n2:cases.0:expression']);
  const check = parseFlowTemplate(JSON.stringify(template));
  assert.ok(check.ok, check.ok ? '' : check.errors.join('\n'));
  const { flowData } = templateToFlowData(check.template, {});
  assert.deepEqual(flowData.nodes[1].config, { cases: ['hasGroup(7)', "event.client_nickname == 'x'"] });
  assert.deepEqual(flowData.edges.map((e: any) => e.sourcePort), ['out', 'case_2', 'else']);
});

test('an action\'s Retry setting survives export and import', () => {
  const flow = {
    nodes: [
      { id: 'n1', type: 'trigger_webhook', label: 'Hook', config: { path: 'h' }, x: 0, y: 0 },
      { id: 'n2', type: 'action_kick', label: 'Kick', config: { reason: 'x', retryAttempts: 3 }, x: 200, y: 0 },
    ],
    edges: [{ id: 'e1', source: 'n1', sourcePort: 'out', target: 'n2', targetPort: 'in' }],
  };
  const check = parseFlowTemplate(JSON.stringify(flowToTemplate(flow, { name: 'Retry' }).template));
  assert.ok(check.ok, check.ok ? '' : check.errors.join('\n'));
  assert.equal(templateToFlowData(check.template, {}).flowData.nodes[1].config.retryAttempts, 3);
});

test('a Debounce node survives export and import with its key and quiet time', () => {
  const flow = {
    nodes: [
      { id: 'n1', type: 'trigger_webhook', label: 'Hook', config: { path: 'h' }, x: 0, y: 0 },
      { id: 'n2', type: 'debounce', label: 'Calm', config: { key: '{{event.clid}}', waitSeconds: '30' }, x: 200, y: 0 },
    ],
    edges: [{ id: 'e1', source: 'n1', sourcePort: 'out', target: 'n2', targetPort: 'in' }],
  };
  const check = parseFlowTemplate(JSON.stringify(flowToTemplate(flow, { name: 'Debounce' }).template));
  assert.ok(check.ok, check.ok ? '' : check.errors.join('\n'));
  assert.deepEqual(templateToFlowData(check.template, {}).flowData.nodes[1].config, { key: '{{event.clid}}', waitSeconds: '30' });
});

test('an Approval node survives export and import; its notified server groups become an input', () => {
  const flow = {
    nodes: [
      { id: 'n1', type: 'trigger_webhook', label: 'Hook', config: { path: 'h' }, x: 0, y: 0 },
      { id: 'n2', type: 'approval', label: 'Ask', config: { text: 'Kick?', timeoutMinutes: 30, approverRoles: 'moderator', notifyGroupIds: '6,9', notifyMode: 'poke' }, x: 200, y: 0 },
      { id: 'n3', type: 'action_kick', label: 'Kick', config: {}, x: 400, y: 0 },
    ],
    edges: [
      { id: 'e1', source: 'n1', sourcePort: 'out', target: 'n2', targetPort: 'in' },
      { id: 'e2', source: 'n2', sourcePort: 'approved', target: 'n3', targetPort: 'in' },
    ],
  };
  const { template } = flowToTemplate(flow, { name: 'Approval' });
  assert.deepEqual(template.inputs.map((i) => i.type), ['servergroup']);
  const check = parseFlowTemplate(JSON.stringify(template));
  assert.ok(check.ok, check.ok ? '' : check.errors.join('\n'));
  const { flowData } = templateToFlowData(check.template, { [template.inputs[0].key]: '12' });
  assert.deepEqual(flowData.nodes[1].config, { text: 'Kick?', timeoutMinutes: 30, approverRoles: 'moderator', notifyGroupIds: '12', notifyMode: 'poke' });
  assert.deepEqual(flowData.edges.map((e: any) => e.sourcePort), ['out', 'approved']);
});

// --- Subflows (#41, stage 2): a file carries the subflows the flow reaches ---

const sfNode = (id: string, type: string, config: any = {}) => ({ id, type, label: id, config, x: 0, y: 0 });
const sfEdge = (source: string, target: string, sourcePort = 'out') => ({ id: `${source}-${target}`, source, sourcePort, target, targetPort: 'in' });
/** "Welcome": moves the client to channel 5, then calls subflow 40, which calls subflow 41. */
function flowWithSubflows() {
  const flow = {
    nodes: [sfNode('t', 'trigger_event', { eventName: 'notifycliententerview' }), sfNode('call', 'subflow_call', { subflowId: 40, params: { clid: '{{event.clid}}' } }), sfNode('mv', 'action_move', { channelId: '5' })],
    edges: [sfEdge('t', 'call'), sfEdge('call', 'mv', 'Done')],
  };
  const outer = { id: 40, name: 'Outer', flowData: {
    nodes: [sfNode('s', 'subflow_start', { params: [{ name: 'clid', type: 'number' }] }), sfNode('c', 'subflow_call', { subflowId: 41, params: {} }), sfNode('x', 'subflow_exit', { name: 'Done' })],
    edges: [sfEdge('s', 'c'), sfEdge('c', 'x', 'Done')],
  } };
  const inner = { id: 41, name: 'Inner', flowData: {
    nodes: [sfNode('s', 'subflow_start', { params: [] }), sfNode('mv', 'action_move', { channelId: '5' }), sfNode('x', 'subflow_exit', { name: 'Done' })],
    edges: [sfEdge('s', 'mv'), sfEdge('mv', 'x')],
  } };
  return { flow, subflows: [outer, inner] };
}

test('subflows: export names them by ref, shares one input across flow and subflows, import gives them back', () => {
  const { flow, subflows } = flowWithSubflows();
  const { template } = flowToTemplate(flow, { name: 'Welcome' }, subflows);
  assert.equal(template.formatVersion, 2);
  assert.deepEqual(template.subflows!.map((s) => [s.ref, s.name]), [['sf1', 'Outer'], ['sf2', 'Inner']]);
  assert.equal(template.flow.nodes.find((n) => n.id === 'call')!.config.subflowId, 'sf1');
  assert.equal(template.subflows![0].flow.nodes.find((n) => n.id === 'c')!.config.subflowId, 'sf2');
  // Channel 5 in the flow and in Inner is one input, with a target in each.
  const channel = template.inputs.find((i) => i.type === 'channel')!;
  assert.deepEqual(channel.targets, [{ node: 'mv', field: 'channelId' }, { node: 'sf2/mv', field: 'channelId' }]);
  assert.equal(templateNodes(template).length, 9);

  const check = parseFlowTemplate(JSON.stringify(template));
  assert.ok(check.ok, check.ok ? '' : check.errors.join('\n'));
  const { flowData, subflows: subs, missing } = templateToFlowData(check.template, { [channel.key]: '9' });
  assert.deepEqual(missing, []);
  assert.equal(flowData.nodes.find((n) => n.id === 'mv')!.config.channelId, '9');
  assert.equal(subs[1].flow.nodes.find((n) => n.id === 'mv')!.config.channelId, '9');
  assert.deepEqual(subs.map((s) => s.flow.imported.subflow), ['sf1', 'sf2']);
  assert.equal(flowData.nodes.find((n) => n.id === 'call')!.config.subflowId, 'sf1', 'the server maps refs onto the new ids');
});

test('subflows: a file without subflows stays format version 1', () => {
  const { template } = flowToTemplate(sampleFlow(), { name: 'Support Desk' });
  assert.equal(template.formatVersion, 1);
  assert.equal(template.subflows, undefined);
  assert.equal(template.kind, undefined);
});

test('subflows: check refuses a missing ref, a circle and Start nodes where they do not belong', () => {
  const { flow, subflows } = flowWithSubflows();
  const good = flowToTemplate(flow, { name: 'Welcome' }, subflows).template;
  const variant = (change: (t: any) => void) => { const t = structuredClone(good); change(t); return checkFlowTemplate(t); };
  const errors = (r: ReturnType<typeof checkFlowTemplate>) => (r.ok ? [] : r.errors).join('\n');
  assert.ok(variant(() => {}).ok, 'positive control');
  assert.match(errors(variant((t) => { t.flow.nodes[1].config.subflowId = 'sf7'; })), /sf7/);
  assert.match(errors(variant((t) => { t.subflows[1].flow.nodes[1] = { ...sfNode('c', 'subflow_call', { subflowId: 'sf1', params: {} }) }; })), /call each other in a circle/);
  assert.match(errors(variant((t) => { t.flow.nodes.push(sfNode('s2', 'subflow_start', { params: [] })); })), /Start|start/);
  assert.match(errors(variant((t) => { t.subflows[0].flow.nodes.shift(); })), /Start|start/);
});

test('a password typed into the text of a WebQuery command is emptied, a vault reference stays', () => {
  const command = 'clientmove clid={{event.clid}} cid=5 cpw=geheim channel_password={{ secret.pw }} channel_flag_password=1 channel_name=a=b';
  const { template } = flowToTemplate({ nodes: [{ id: 'a', type: 'action_webquery', config: { command }, x: 0, y: 0 }], edges: [] }, { name: 'X' });
  assert.equal(template.flow.nodes[0].config.command, command.replace('geheim', '').replace('{{ secret.pw }}', '{{secret.pw}}'));
  assert.deepEqual(template.secrets, [{ node: 'a', field: 'command' }]);
});

test('templateIdFromName: letters and digits, one dash between, none at the ends', () => {
  const cases = { ' My Flow! ': 'my-flow', '--a--b--': 'a-b', 'Ä ö': 'a-o', 'ﬁ-': 'fi', '-': 'flow', '': 'flow', '漢字': 'flow', '1 & 2': '1-2' };
  for (const [name, id] of Object.entries(cases)) assert.equal(templateIdFromName(name), id, name);
});
