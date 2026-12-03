/* eslint-disable */
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  const folderName = $('folderName');
  const folderColor = $('folderColor');
  const folderColorPicker = $('folderColorPicker');
  const readonlyMode = $('readonlyMode');
  const scopeEl = $('scope');
  const agentAccessEl = $('agentAccess');

  function updateWriteApproval() {
    $('agentWriteApproval').disabled = scopeEl.value === 'project';
  }
  scopeEl.addEventListener('change', updateWriteApproval);
  updateWriteApproval();

  const colorPicker = window.ViewstorColorPicker.attach({
    textEl: folderColor,
    pickerEl: folderColorPicker,
    swatchEl: $('colorSwatchFill'),
    clearBtn: $('btnClearColor'),
    randomBtn: $('btnRandomColor'),
    paletteEl: $('colorPalette'),
  });

  $('btnSave').addEventListener('click', function () {
    document.querySelectorAll('.error-text').forEach(function (el) { el.remove(); });
    if (!String(folderName.value || '').trim()) {
      const err = document.createElement('div');
      err.className = 'error-text';
      err.textContent = 'Folder name is required';
      (folderName.closest('.form-group') || folderName.parentNode).appendChild(err);
      return;
    }
    vscode.postMessage({
      type: 'save',
      data: {
        name: String(folderName.value).trim(),
        color: colorPicker.getValue(),
        readonly: readonlyMode.checked ? 'true' : 'false',
        scope: scopeEl.value,
        agentAccess: agentAccessEl.value || '',
        agentWriteApproval: $('agentWriteApproval').value,
        agentAnonymization: $('agentAnonymization').value,
        agentAnonymizationStrategy: $('agentAnonymizationStrategy').value,
      },
    });
  });

  $('btnCancel').addEventListener('click', function () {
    vscode.postMessage({ type: 'cancel' });
  });
})();
