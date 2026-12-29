(function (root) {
  'use strict';

  // Diff only has rendered text. Result supplies the database column type.
  function copyAsText(headers, rows, format, isNumeric = value => /^-?\d+(\.\d+)?$/.test(value)) {
    switch (format) {
      case 'tsv':
      case 'tsv-header':
        return (format === 'tsv-header' ? headers.join('\t') + '\n' : '') +
          rows.map(row => row.join('\t')).join('\n');
      case 'csv': {
        const escape = value => /[,"\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
        return [headers, ...rows].map(row => row.map(escape).join(',')).join('\n');
      }
      case 'onerow-sq':
      case 'onerow-dq': {
        const quote = format === 'onerow-sq' ? "'" : '"';
        const values = [];
        for (const row of rows) {
          row.forEach((value, i) => {
            if (value === '' || value === 'NULL' || value === 'null') values.push('NULL');
            else if (isNumeric(value, i)) values.push(value);
            else values.push(quote + value.replaceAll(quote, quote + quote) + quote);
          });
        }
        return values.join(', ');
      }
      case 'md': {
        const widths = headers.map(h => Math.max(3, h.length));
        for (const row of rows) row.forEach((v, i) => { widths[i] = Math.max(widths[i], v.length); });
        const line = row => '| ' + row.map((v, i) => v.padEnd(widths[i])).join(' | ') + ' |';
        return line(headers) + '\n|' + widths.map(w => '-'.repeat(w + 2)).join('|') + '|\n' +
          rows.map(line).join('\n');
      }
      case 'json':
        return JSON.stringify(rows.map(row => {
          const item = Object.create(null);
          headers.forEach((name, i) => { item[name] = row[i]; });
          return item;
        }), null, 2);
    }
  }

  function buildCopyMenuItems(onCopy) {
    return [
      ['Copy', 'tsv'],
      ['Copy as One-row (SQL)', 'onerow-sq'],
      ['Copy as One-row (JSON)', 'onerow-dq'],
      ['Copy as CSV', 'csv'],
      ['Copy as TSV (Slack)', 'tsv-header'],
      ['Copy as Markdown', 'md'],
      ['Copy as JSON', 'json'],
    ].map(([label, format]) => ({ label, onClick: () => onCopy(format) }));
  }

  root.ViewstorDataGrid = { copyAsText, buildCopyMenuItems };
})(window);
