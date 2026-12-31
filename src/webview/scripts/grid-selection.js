// Result has an editable grid with its own selection and resize handles.
// Load this controller only for read-only tables.
(function (grid) {
  'use strict';

  // A Diff selection is one rectangle in one table. Keep its bounds instead
  // of serializing every cell coordinate and sorting them again on copy.
  function createSelectionManager(cellSelector) {
    let range = null;
    let dragging = false;
    let frame = null;
    let pending = null;

    function clearStyles() {
      if (!range) return;
      range.table.querySelectorAll('td.cell-selected').forEach(td => {
        td.classList.remove('cell-selected', 'sel-top', 'sel-bottom', 'sel-left', 'sel-right');
      });
    }

    function clearAll() {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = pending = null;
      dragging = false;
      clearStyles();
      range = null;
    }

    function select(td, extend) {
      const table = td.closest('table');
      const row = td.parentElement.sectionRowIndex;
      const col = td.cellIndex;
      const sameTable = range && range.table === table;
      const anchorRow = extend && sameTable ? range.anchorRow : row;
      const anchorCol = extend && sameTable ? range.anchorCol : col;
      if (sameTable && range.row === row && range.col === col &&
          range.anchorRow === anchorRow && range.anchorCol === anchorCol) return;

      clearStyles();
      const top = Math.min(anchorRow, row), bottom = Math.max(anchorRow, row);
      const left = Math.min(anchorCol, col), right = Math.max(anchorCol, col);
      range = { table, anchorRow, anchorCol, row, col, top, bottom, left, right };
      const rows = table.tBodies[0].rows;
      for (let r = top; r <= bottom; r++) {
        const cells = rows[r].cells;
        for (let c = left; c <= right; c++) {
          const cell = cells[c];
          if (!cell) continue;
          cell.classList.add('cell-selected');
          if (r === top) cell.classList.add('sel-top');
          if (r === bottom) cell.classList.add('sel-bottom');
          if (c === left) cell.classList.add('sel-left');
          if (c === right) cell.classList.add('sel-right');
        }
      }
    }

    function copy(format) {
      if (!range) return;
      const { table, top, bottom, left, right } = range;
      const preserveWhitespace = table.matches('.diff-table');
      function cellText(cell) {
        const text = cell?.textContent || '';
        return preserveWhitespace ? text : text.trim();
      }
      const headers = [];
      for (let c = left; c <= right; c++) {
        const text = cellText(table.tHead?.rows[0]?.cells[c]);
        headers.push(!text && format === 'json' ? 'col' + (c - left) : text);
      }
      const rows = [];
      for (let r = top; r <= bottom; r++) {
        const cells = table.tBodies[0].rows[r].cells;
        const row = [];
        for (let c = left; c <= right; c++) row.push(cellText(cells[c]));
        rows.push(row);
      }
      navigator.clipboard.writeText(grid.copyAsText(headers, rows, format));
    }

    document.addEventListener('mousedown', e => {
      if (e.button !== 0) return;
      const td = e.target.closest(cellSelector);
      if (!td) {
        if (!e.target.closest('.viewstor-ctx-menu')) clearAll();
        return;
      }
      e.preventDefault();
      // preventDefault also prevents focus leaving the search or SQL field.
      document.activeElement?.blur();
      select(td, e.shiftKey);
      dragging = true;
    });

    function flushDrag() {
      frame = null;
      const td = document.elementFromPoint(pending.clientX, pending.clientY)?.closest(cellSelector);
      pending = null;
      if (td && td.closest('table') === range.table) select(td, true);
    }

    document.addEventListener('mousemove', e => {
      if (!dragging) return;
      pending = e;
      if (frame === null) frame = requestAnimationFrame(flushDrag);
    });

    document.addEventListener('mouseup', () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
        flushDrag();
      }
      dragging = false;
    });

    document.addEventListener('contextmenu', e => {
      const td = e.target.closest(cellSelector);
      if (!td) return;
      e.preventDefault();
      if (!td.classList.contains('cell-selected')) select(td, false);
      window.ViewstorContextMenu.open({
        x: e.clientX, y: e.clientY, items: grid.buildCopyMenuItems(copy),
      });
    });

    document.addEventListener('keydown', e => {
      if (!range || e.defaultPrevented || e.target.closest?.('input, textarea, select, [contenteditable], vscode-textfield')) return;
      if (e.key === 'Escape') clearAll();
      else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyC') {
        e.preventDefault();
        copy('tsv');
      }
    });

    return { clearAll };
  }

  grid.createSelectionManager = createSelectionManager;
})(window.ViewstorDataGrid);
