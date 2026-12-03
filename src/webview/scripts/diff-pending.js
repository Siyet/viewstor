(function () {
  const vscode = acquireVsCodeApi();
  document.getElementById('pickRight').addEventListener('click', () => {
    vscode.postMessage({ type: 'pickRightTable' });
  });
})();
