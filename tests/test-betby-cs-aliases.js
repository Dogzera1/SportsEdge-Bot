'use strict';

// auge.bet (Betby) CS names must pair through CS_ALIASES like Pinnacle does (HLTV "Natus Vincere" × book "NAVI").
const { _sameName } = require('../lib/betby-odds');

module.exports = function (t) {
  t.test("betby _sameName cs: 'Natus Vincere' pairs with 'NAVI'", () => {
    t.assert(_sameName('cs', 'Natus Vincere', 'NAVI') === true && _sameName('cs', '1win', '1W') === true, 'alias');
  });
};
