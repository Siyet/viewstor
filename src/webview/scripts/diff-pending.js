(function () {
  const vscode = acquireVsCodeApi();
  const left = document.getElementById('pickLeft');
  const right = document.getElementById('pickRight');
  right.addEventListener('click', () => vscode.postMessage({ type: 'pickRightTable' }));
  if (!left) return;

  left.addEventListener('click', () => vscode.postMessage({ type: 'pickLeftTable' }));
  window.addEventListener('message', ({ data }) => {
    if (data.type === 'selected') {
      const label = document.getElementById(data.side === 'left' ? 'labelLeft' : 'labelRight');
      label.textContent = data.label;
      label.hidden = false;
    } else if (data.type === 'loading') {
      document.getElementById('loading').hidden = !data.active;
      left.disabled = right.disabled = data.active;
    }
  });
})();
