import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectImageType } from './icons.routes.js';

test('an SVG needs an <svg> element, "<?xml" alone is any XML file (#637)', () => {
  const type = (text: string) => detectImageType(Buffer.from(text));
  const longComment = `<!-- ${'x'.repeat(2000)} -->`;
  for (const svg of [
    '<svg xmlns="http://www.w3.org/2000/svg"/>', '\uFEFF\n<svg>\n</svg>', '<?xml version="1.0"?>\n<!DOCTYPE svg PUBLIC "a" "b">\n<svg\nwidth="1"></svg>',
    `<?xml version="1.0"?>${longComment}<svg width="1"/>`, '<?xml version="1.0"?><svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>',
  ]) assert.equal(type(svg), 'image/svg+xml', svg.slice(0, 60));
  for (const other of ['<?xml version="1.0"?><config><name>x</name></config>', '<?xml version="1.0"?><svgs/>', '<?xml', '<html><svg width="1"/></html>', 'text <svg width="1"/>', '']) {
    assert.equal(type(other), null, other);
  }
});
