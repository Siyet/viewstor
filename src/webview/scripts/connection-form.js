/* eslint-disable */
(function () {
  const vscode = acquireVsCodeApi();

  const defaultPorts = { postgresql: 5432, redis: 6379, clickhouse: 8123, sqlite: 0, kafka: 9092, mssql: 1433, qdrant: 6333, mongodb: 27017, neo4j: 7687, mysql: 3306 };

  // VS Code custom elements expose `value` / `checked` properties just like
  // native form controls and emit `change` / `input` events. Wrappers below
  // hide minor quirks (initial property hydration, etc.).
  const dbType = $('dbType');
  const connName = $('connName');
  const host = $('host');
  const port = $('port');
  const username = $('username');
  const password = $('password');
  const database = $('database');
  const ssl = $('ssl');
  const connId = $('connId');
  const folderId = $('folderId');
  const authFields = $('authFields');
  const hostPortRow = $('hostPortRow');
  const sslGroup = $('sslGroup');
  const proxyGroup = $('proxyGroup');
  const testResult = $('testResult');
  const connColor = $('connColor');
  const connColorPicker = $('connColorPicker');
  const readonlyMode = $('readonlyMode');
  const advancedSection = $('advancedSection');

  const btnSave = $('btnSave');
  const btnTest = $('btnTest');
  const btnCancel = $('btnCancel');

  const dbFields = $('dbFields');
  const redisDbField = $('redisDbField');
  const redisDb = $('redisDb');

  const proxyType = $('proxyType');
  const sshFields = $('sshFields');
  const proxyFields = $('proxyFields');
  const sshHop2Enabled = $('sshHop2Enabled');
  const sshHop2Fields = $('sshHop2Fields');

  const sqliteFileField = $('sqliteFileField');
  const sqliteFile = $('sqliteFile');

  function $(id) { return document.getElementById(id); }

  const colorPicker = window.ViewstorColorPicker.attach({
    textEl: connColor,
    pickerEl: connColorPicker,
    swatchEl: $('colorSwatchFill'),
    clearBtn: $('btnClearColor'),
    randomBtn: $('btnRandomColor'),
    paletteEl: $('colorPalette'),
  });

  const installButton = $('downloadAdapter');
  installButton.addEventListener('click', () => {
    installButton.disabled = true;
    vscode.postMessage({ type: 'installAdapter', databaseType: dbType.value });
  });
  function updateFieldVisibility() {
    vscode.postMessage({ type: 'adapterStatus', databaseType: dbType.value });
    const isRedis = dbType.value === 'redis';
    const isSqlite = dbType.value === 'sqlite';
    const isQdrant = dbType.value === 'qdrant';
    const isKafka = dbType.value === 'kafka';
    // Kafka uses host/port + optional SASL creds (username/password) but has no
    // SQL-style "databases" — topics live under a single cluster.
    const showDbChips = !isRedis && !isSqlite && !isKafka && !isQdrant;
    const showAuth = !isRedis && !isSqlite && !isQdrant;
    $('qdrantApiKeyField').classList.toggle('hidden', !isQdrant);
    $('mongoAuthDbField').classList.toggle('hidden', dbType.value !== 'mongodb');
    $('neoSettings').classList.toggle('hidden', dbType.value !== 'neo4j');
    $('mysqlSettings').classList.toggle('hidden', dbType.value !== 'mysql');
    authFields.style.display = showAuth ? 'block' : 'none';
    dbFields.style.display = showDbChips ? 'block' : 'none';
    if (hostPortRow) hostPortRow.style.display = isSqlite ? 'none' : '';
    redisDbField.classList.toggle('hidden', !isRedis);
    sqliteFileField.classList.toggle('hidden', !isSqlite);
    const kafkaHint = $('kafkaHint');
    if (kafkaHint) kafkaHint.classList.toggle('hidden', !isKafka);
    $('kafkaSaslGroup').classList.toggle('hidden', !isKafka);
    if (sslGroup) sslGroup.style.display = isSqlite ? 'none' : '';
    if (proxyGroup) proxyGroup.style.display = (isSqlite || isKafka || isQdrant || dbType.value === 'mongodb' || dbType.value === 'neo4j' || dbType.value === 'mysql') ? 'none' : '';
    const hiddenSchemasGroup = $('hiddenSchemasGroup');
    if (hiddenSchemasGroup) hiddenSchemasGroup.style.display = (isSqlite || isKafka || isQdrant || dbType.value === 'mongodb' || dbType.value === 'neo4j') ? 'none' : '';
    updateProxyVisibility();
  }

  function updateProxyVisibility() {
    const pt = dbType.value === 'kafka' || dbType.value === 'sqlite' ? 'none' : proxyType.value;
    sshFields.classList.toggle('hidden', pt !== 'ssh');
    proxyFields.classList.toggle('hidden', pt !== 'socks5' && pt !== 'http');
    sshHop2Fields.classList.toggle('hidden', pt !== 'ssh' || !sshHop2Enabled.checked);
  }
  proxyType.addEventListener('change', updateProxyVisibility);
  sshHop2Enabled.addEventListener('change', updateProxyVisibility);

  let testId = 0;
  let portManuallyChanged = false;
  function refreshConnectionFields() {
    testId++;
    testResult.className = 'test-result hidden';
    btnSave.disabled = btnTest.disabled = true;
    updateFieldVisibility();
  }

  dbType.addEventListener('change', function () {
    refreshConnectionFields();
    if (!portManuallyChanged) {
      port.value = String(defaultPorts[dbType.value] ?? '');
    }
  });

  port.addEventListener('input', function () { portManuallyChanged = true; });

  customElements.whenDefined('vscode-single-select').then(() => dbType.updateComplete).then(updateFieldVisibility);

  // Databases chips
  const databases = $('databases');
  const dbDropdown = $('dbDropdown');
  const dbInput = $('dbInput');
  const chipsContainer = $('chipsContainer');
  let dbListCache = [];
  let dbFetched = false;
  let selectedDbs = [];

  function initChips() {
    selectedDbs = [];
    if (database.value.trim()) selectedDbs.push(database.value.trim());
    if (databases.value) {
      databases.value.split(',').filter(Boolean).forEach(function (db) {
        if (selectedDbs.indexOf(db) < 0) selectedDbs.push(db);
      });
    }
    renderChips();
  }

  function syncHiddenFields() {
    database.value = selectedDbs[0] || '';
    databases.value = selectedDbs.slice(1).join(',');
  }

  function addChip(name) {
    name = name.trim();
    if (!name || selectedDbs.indexOf(name) >= 0) return;
    selectedDbs.push(name);
    syncHiddenFields();
    renderChips();
  }

  function removeChip(name) {
    selectedDbs = selectedDbs.filter(function (d) { return d !== name; });
    syncHiddenFields();
    renderChips();
  }

  function renderChips() {
    chipsContainer.querySelectorAll('.chip').forEach(function (el) { el.remove(); });
    selectedDbs.forEach(function (name, idx) {
      const chip = document.createElement('span');
      chip.className = 'chip' + (idx === 0 ? ' primary' : '');
      const nameSpan = document.createElement('span');
      nameSpan.textContent = name;
      const x = document.createElement('span');
      x.className = 'chip-remove';
      x.textContent = '\u00d7';
      x.addEventListener('click', function () { removeChip(name); });
      chip.appendChild(nameSpan);
      chip.appendChild(document.createTextNode(' '));
      chip.appendChild(x);
      chipsContainer.insertBefore(chip, dbInput);
    });
  }

  function showDbDropdown() {
    const filter = dbInput.value.trim().toLowerCase();
    const items = dbListCache.filter(function (n) {
      return n.toLowerCase().includes(filter) && selectedDbs.indexOf(n) < 0;
    });
    if (items.length === 0) { dbDropdown.classList.add('hidden'); return; }
    dbDropdown.innerHTML = '';
    items.forEach(function (name) {
      const div = document.createElement('div');
      div.className = 'db-option';
      div.textContent = name;
      div.addEventListener('mousedown', function (e) {
        e.preventDefault();
        addChip(name);
        dbInput.value = '';
        dbDropdown.classList.add('hidden');
      });
      dbDropdown.appendChild(div);
    });
    dbDropdown.classList.remove('hidden');
  }

  dbInput.addEventListener('focus', function () {
    if (!dbFetched && host.value.trim()) {
      dbFetched = true;
      vscode.postMessage({ type: 'fetchDatabases', config: getFormData() });
    } else {
      showDbDropdown();
    }
  });
  dbInput.addEventListener('input', showDbDropdown);
  dbInput.addEventListener('blur', function () {
    setTimeout(function () { dbDropdown.classList.add('hidden'); }, 150);
  });

  let dropdownIdx = -1;
  function updateDropdownHighlight() {
    const options = dbDropdown.querySelectorAll('.db-option');
    options.forEach(function (o, i) { o.classList.toggle('active', i === dropdownIdx); });
    if (dropdownIdx >= 0 && options[dropdownIdx]) {
      options[dropdownIdx].scrollIntoView({ block: 'nearest' });
    }
  }

  dbInput.addEventListener('keydown', function (e) {
    const options = dbDropdown.querySelectorAll('.db-option');
    const isOpen = !dbDropdown.classList.contains('hidden') && options.length > 0;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) { showDbDropdown(); return; }
      dropdownIdx = Math.min(dropdownIdx + 1, options.length - 1);
      updateDropdownHighlight();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (isOpen) { dropdownIdx = Math.max(dropdownIdx - 1, 0); updateDropdownHighlight(); }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (isOpen && dropdownIdx >= 0 && options[dropdownIdx]) {
        addChip(options[dropdownIdx].textContent);
        dbInput.value = '';
        dbDropdown.classList.add('hidden');
        dropdownIdx = -1;
      } else if (dbInput.value.trim()) {
        addChip(dbInput.value);
        dbInput.value = '';
        dbDropdown.classList.add('hidden');
        dropdownIdx = -1;
      }
      return;
    }
    if (e.key === 'Escape' && isOpen) {
      dbDropdown.classList.add('hidden');
      dropdownIdx = -1;
      return;
    }
    if (e.key === 'Backspace' && !dbInput.value && selectedDbs.length > 0) {
      removeChip(selectedDbs[selectedDbs.length - 1]);
    }
    dropdownIdx = -1;
  });
  chipsContainer.addEventListener('click', function () { dbInput.focus(); });

  initChips();

  // Scope hint
  const scopeEl = $('scope');
  const scopeHint = $('scopeHint');
  function updateScopeHint() {
    const isProject = scopeEl.value === 'project';
    scopeHint.classList.toggle('hidden', !isProject);
    $('agentWriteApproval').disabled = isProject;
  }
  scopeEl.addEventListener('change', updateScopeHint);
  updateScopeHint();

  function valueOf(el) { return (el && el.value != null) ? String(el.value) : ''; }

  function getFormData() {
    const isRedis = dbType.value === 'redis';
    const isSqlite = dbType.value === 'sqlite';
    const isQdrant = dbType.value === 'qdrant';
    const isKafka = dbType.value === 'kafka';
    return {
      id: connId.value || '',
      name: valueOf(connName).trim(),
      type: dbType.value,
      host: valueOf(host).trim(),
      port: valueOf(port),
      username: isQdrant ? '' : valueOf(username).trim(),
      password: isQdrant ? valueOf($('qdrantApiKey')) : valueOf(password),
      database: isRedis ? valueOf(redisDb) : isSqlite ? valueOf(sqliteFile).trim() : isKafka || isQdrant ? '' : database.value.trim(),
      databases: (isRedis || isSqlite || isKafka || isQdrant) ? '' : databases.value.trim(),
      mongoReplicaSet: valueOf($('mongoReplicaSet')).trim(),
      mongoAuthDb: valueOf($('mongoAuthDb')).trim(),
      neoAuth: $('neoAuth').value,
      neoProtocol: $('neoProtocol').value,
      mysqlPublicKey: valueOf($('mysqlPublicKey')).trim(),
      mysqlCharset: $('mysqlCharset').value,
      saslMechanism: isKafka ? $('saslMechanism').value : '',
      ssl: ssl.checked ? 'true' : 'false',
      color: colorPicker.getValue(),
      readonly: readonlyMode.checked ? 'true' : 'false',
      folderId: folderId.value || '',
      scope: scopeEl.value,
      safeMode: $('safeMode').value,
      agentAccess: $('agentAccess').value,
      agentWriteApproval: $('agentWriteApproval').value,
      proxyType: isKafka || isQdrant || dbType.value === 'mongodb' || dbType.value === 'neo4j' || dbType.value === 'mysql' ? 'none' : proxyType.value,
      sshHost: valueOf($('sshHost')).trim(),
      sshPort: valueOf($('sshPort')),
      sshUsername: valueOf($('sshUsername')).trim(),
      sshPassword: valueOf($('sshPassword')),
      sshPrivateKey: valueOf($('sshPrivateKey')).trim(),
      sshPassphrase: valueOf($('sshPassphrase')),
      sshHop2Enabled: sshHop2Enabled.checked ? 'true' : 'false',
      sshHop2Host: valueOf($('sshHop2Host')).trim(),
      sshHop2Port: valueOf($('sshHop2Port')),
      sshHop2Username: valueOf($('sshHop2Username')).trim(),
      sshHop2Password: valueOf($('sshHop2Password')),
      sshHop2PrivateKey: valueOf($('sshHop2PrivateKey')).trim(),
      sshHop2Passphrase: valueOf($('sshHop2Passphrase')),
      proxyHost: valueOf($('proxyHost')).trim(),
      proxyPort: valueOf($('proxyPort')),
      proxyUsername: valueOf($('proxyUsername')).trim(),
      proxyPassword: valueOf($('proxyPassword')),
      hiddenSchemas: valueOf($('hiddenSchemas')).trim(),
      agentAnonymization: $('agentAnonymization').value,
      agentAnonymizationStrategy: $('agentAnonymizationStrategy').value,
    };
  }

  function showError(field, message) {
    const err = document.createElement('div');
    err.className = 'error-text';
    err.textContent = message;
    const target = field.closest('.form-group') || field.parentNode;
    target.appendChild(err);
  }

  function validate() {
    let valid = true;
    const isSqlite = dbType.value === 'sqlite';
    document.querySelectorAll('.error-text').forEach(function (el) { el.remove(); });

    if (!valueOf(connName).trim()) { showError(connName, 'Connection name is required'); valid = false; }
    if (isSqlite) {
      if (!valueOf(sqliteFile).trim()) { showError(sqliteFile, 'Database file path is required'); valid = false; }
    } else {
      if (!valueOf(host).trim()) { showError(host, 'Host is required'); valid = false; }
      const portNum = Number(valueOf(port));
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        showError(port, port.dataset.error);
        valid = false;
      }
    }
    return valid;
  }

  btnSave.addEventListener('click', function () {
    if (!validate()) return;
    vscode.postMessage({ type: 'save', config: getFormData() });
  });

  btnTest.addEventListener('click', function () {
    if (!validate()) return;
    btnTest.disabled = true;
    testResult.textContent = 'Testing connection...';
    testResult.className = 'test-result testing';
    vscode.postMessage({ type: 'testConnection', testId: ++testId, config: getFormData() });
  });

  btnCancel.addEventListener('click', function () {
    vscode.postMessage({ type: 'cancel' });
  });

  window.addEventListener('message', function (event) {
    const message = event.data;
    switch (message.type) {
      case 'adapterStatus':
        if (message.databaseType !== dbType.value) break;
        $('adapterStep').hidden = !message.missing;
        $('connectionSettings').hidden = !!message.missing;
        btnSave.disabled = btnTest.disabled = !!message.missing;
        installButton.disabled = false;
        if (message.missing) installButton.textContent = 'Download ' + message.missing + ' adapter';
        break;
      case 'testResult':
        if (message.testId !== testId) break;
        btnTest.disabled = false;
        testResult.textContent = message.message || '';
        if (message.status === 'success') testResult.className = 'test-result success';
        else if (message.status === 'failure') testResult.className = 'test-result failure';
        else testResult.className = 'test-result testing';
        break;

      case 'setConfig':
        if (message.config) {
          const c = message.config;
          connId.value = c.id || '';
          dbType.value = c.type || 'postgresql';
          $('mongoReplicaSet').value = c.options?.replicaSet || '';
          $('mongoAuthDb').value = c.options?.authSource || 'admin';
          $('neoAuth').value = c.options?.authType || 'basic';
          $('neoProtocol').value = c.options?.protocol || 'bolt';
          $('mysqlPublicKey').value = c.options?.serverPublicKey || '';
          $('mysqlCharset').value = c.options?.charset || 'utf8mb4';
          connName.value = c.name || '';
          host.value = c.host || 'localhost';
          port.value = String(c.port || defaultPorts[c.type || 'postgresql']);
          username.value = c.username || '';
          if (c.type === 'qdrant') $('qdrantApiKey').value = c.password || '';
          else password.value = c.password || '';
          database.value = c.database || '';
          databases.value = (c.databases || []).join(',');
          if (c.type === 'redis') redisDb.value = c.database || '0';
          if (c.type === 'sqlite') sqliteFile.value = c.database || '';
          initChips();
          ssl.checked = !!c.ssl;
          colorPicker.setValue(c.color || '');
          readonlyMode.checked = !!c.readonly;
          folderId.value = c.folderId || '';
          scopeEl.value = c.scope || 'user';
          $('safeMode').value = c.safeMode || '';
          $('agentAccess').value = c.agentAccess || '';
          $('agentWriteApproval').value = c.agentWriteApproval || '';
          updateScopeHint();
          $('agentAnonymization').value = c.agentAnonymization || '';
          $('agentAnonymizationStrategy').value = c.agentAnonymizationStrategy || '';
          $('hiddenSchemas').value = c.hiddenSchemas ? Object.values(c.hiddenSchemas).flat().join(', ') : '';
          $('saslMechanism').value = c.options?.saslMechanism || 'plain';
          proxyType.value = c.proxy?.type || 'none';
          if (c.proxy) {
            $('sshHost').value = c.proxy.sshHost || '';
            $('sshPort').value = String(c.proxy.sshPort || 22);
            $('sshUsername').value = c.proxy.sshUsername || '';
            $('sshPassword').value = c.proxy.sshPassword || '';
            $('sshPrivateKey').value = c.proxy.sshPrivateKey || '';
            $('sshPassphrase').value = c.proxy.sshPassphrase || '';
            const hop2 = c.proxy.sshHops && c.proxy.sshHops[0];
            sshHop2Enabled.checked = !!hop2;
            $('sshHop2Host').value = (hop2 && hop2.host) || '';
            $('sshHop2Port').value = String((hop2 && hop2.port) || 22);
            $('sshHop2Username').value = (hop2 && hop2.username) || '';
            $('sshHop2Password').value = (hop2 && hop2.password) || '';
            $('sshHop2PrivateKey').value = (hop2 && hop2.privateKey) || '';
            $('sshHop2Passphrase').value = (hop2 && hop2.passphrase) || '';
            $('proxyHost').value = c.proxy.proxyHost || '';
            $('proxyPort').value = String(c.proxy.proxyPort || 1080);
            $('proxyUsername').value = c.proxy.proxyUsername || '';
            $('proxyPassword').value = c.proxy.proxyPassword || '';
          }
        } else {
          const defaults = message.defaults || {};
          if (defaults.folderId) folderId.value = defaults.folderId;
          if (defaults.readonly) readonlyMode.checked = true;
        }
        refreshConnectionFields();
        break;

      case 'databaseList':
        dbListCache = message.databases || [];
        showDbDropdown();
        break;
    }
  });
})();
