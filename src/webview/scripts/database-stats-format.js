(function () {
  'use strict';

  function sortTopTables(rows, key, direction) {
    const selector = function (row) {
      switch (key) {
        case 'size': return row.sizeBytes;
        case 'rows': return row.rowCount;
        case 'indexes': return row.indexesSizeBytes;
        case 'dead': return row.deadTuplesPct;
        case 'name': return row.name;
        default: return null;
      }
    };
    return rows.slice().sort(function (a, b) {
      const av = selector(a);
      const bv = selector(b);
      if (av === null || av === undefined) return bv === null || bv === undefined ? 0 : 1;
      if (bv === null || bv === undefined) return -1;
      if (typeof av === 'number' && typeof bv === 'number') {
        return direction === 'asc' ? av - bv : bv - av;
      }
      const as = String(av);
      const bs = String(bv);
      return direction === 'asc' ? as.localeCompare(bs) : bs.localeCompare(as);
    });
  }

  function maxNumericValue(values) {
    let max = 0;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (typeof v === 'number' && v > max) max = v;
    }
    return max;
  }

  window.ViewstorDatabaseStatsFormat = { sortTopTables, maxNumericValue };
})();
