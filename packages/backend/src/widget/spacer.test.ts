import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpacerInfo } from './build-widget-tree.js';

// Expected values follow the TeamSpeak 6 client's own spacer rules (client_ui main.js).
describe('parseSpacerInfo', () => {
  const top = (name: string) => parseSpacerInfo(name, true);

  it('accepts any suffix after "spacer" and repeats text for [*', () => {
    assert.deepEqual(top('[*spacerdxC001]₪'), { isSpacer: true, spacerType: 'repeat', spacerText: '₪' });
    assert.equal(top('[*spacer12]=').spacerType, 'repeat');
    assert.equal(top('[*spacer]===').spacerType, 'repeat');
  });

  it('aligns by prefix and keeps spaces', () => {
    assert.deepEqual(top('[cspacerA] Center '), { isSpacer: true, spacerType: 'center', spacerText: ' Center ' });
    assert.equal(top('[rspacer1]Right').spacerType, 'right');
    assert.equal(top('[lspacer]Left').spacerType, 'left');
    assert.equal(top('[spacer0]Plain').spacerType, 'left');
    assert.equal(top('[xyzspacer]Other').spacerType, 'left');
  });

  it('draws lines for the line tokens and nothing for an empty text', () => {
    assert.equal(top('[spacer1]___').spacerType, 'line');
    assert.equal(top('[*spacer2]---').spacerType, 'dashline');
    assert.equal(top('[cspacer3]...').spacerType, 'dotline');
    assert.equal(top('[spacer4]-.-').spacerType, 'dashline');
    assert.equal(top('[spacer5]').spacerType, 'none');
  });

  it('is an ordinary channel when not a permanent top-level channel or not spacer syntax', () => {
    assert.equal(parseSpacerInfo('[*spacer1]=', false).isSpacer, false);
    assert.equal(top('[SPACER]x').isSpacer, false);
    assert.equal(top('Lobby [spacer]').isSpacer, false);
    assert.equal(top('[spaceship]x').isSpacer, false);
  });
});
