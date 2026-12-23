'use strict';
const assert = require('assert');
const { safeMarkdown, plainText } = require('../lib/telegram-markdown');

module.exports = function (t) {
  t.test('names with underscores are escaped, formatting stays', () => {
    assert.strictEqual(safeMarkdown('`feed_cs_stale`\nFeed: last_ok=7min\n_Enviado via bot [esports]._'),
      '`feed_cs_stale`\nFeed: last\\_ok=7min\n_Enviado via bot [esports]._');
    assert.strictEqual(safeMarkdown('*G2 x FNC* [link](http://a.b/c_d)'), '*G2 x FNC* [link](http://a.b/c_d)');
  });

  t.test('unpaired delimiters become text', () => {
    assert.strictEqual(safeMarkdown('5 * 3 [map 1'), '5 \\* 3 \\[map 1');
    assert.strictEqual(safeMarkdown('já \\_escapado'), 'já \\_escapado');
  });

  t.test('italic holding an underscore loses the italic, not the message', () => {
    assert.strictEqual(safeMarkdown('_use mt_calib agora_'), 'use mt\\_calib agora');
  });

  t.test('plain retry keeps the underscores of names', () => {
    assert.strictEqual(plainText('*Alerta* last\\_ok'), 'Alerta last_ok');
  });
};
