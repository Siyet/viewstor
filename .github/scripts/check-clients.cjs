const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const root = process.argv[2];
const load = createRequire(path.join(root, 'extension', 'dist', 'extension.js'));
const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter(f => f.isFile());
assert.ok(files.length <= 5000);
assert.ok(files.filter(f => /\.js$/i.test(f.name)).length <= 100);

assert.equal(typeof load('ssh2').Client, 'function');
assert.equal(typeof load('./clients/mssql').ConnectionPool, 'function');
assert.equal(typeof load('./clients/mongodb').MongoClient, 'function');
assert.equal(typeof load('./clients/mysql').createPool, 'function');
assert.equal(typeof load('./clients/neo4j').driver, 'function');
