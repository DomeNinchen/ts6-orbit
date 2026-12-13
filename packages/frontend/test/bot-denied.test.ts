import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownPowerFor } from '../src/lib/bot-denied.ts';

test('ownPowerFor: a needed value maps to the bot\'s own power (#543 follow-up)', () => {
  assert.equal(ownPowerFor('i_client_needed_private_textmessage_power'), 'i_client_private_textmessage_power');
  assert.equal(ownPowerFor('i_channel_needed_join_power'), 'i_channel_join_power');
  assert.equal(ownPowerFor('i_channel_needed_permission_modify_power'), 'i_channel_permission_modify_power');
  assert.equal(ownPowerFor('i_group_needed_member_add_power'), 'i_group_member_add_power');
  assert.equal(ownPowerFor('i_ft_needed_file_upload_power'), 'i_ft_file_upload_power');
});

test('ownPowerFor: everything else has no counterpart', () => {
  // the bot's own power already (join refusal reports this one)
  assert.equal(ownPowerFor('i_channel_join_power'), null);
  assert.equal(ownPowerFor('b_client_channel_textmessage_send'), null);
  // TS6 names without a plain counterpart
  assert.equal(ownPowerFor('i_needed_modify_power_client_talk_power'), null);
  assert.equal(ownPowerFor('b_channel_modify_needed_talk_power'), null);
  assert.equal(ownPowerFor('b_virtualserver_modify_needed_identity_security_level'), null);
  // no name looked up
  assert.equal(ownPowerFor('id 222'), null);
});
